import { describe, test, expect } from "bun:test"
import { EgressPool, parseWireproxyConfig, resolveEgressEntries } from "../src/egress-pool.ts"
import { readFileSync, mkdtempSync, writeFileSync, rmSync } from "node:fs"
import os from "node:os"
import path from "node:path"

function makePool(extra: Record<string, unknown> = {}) {
  let now = 1_000_000
  const pool = new EgressPool({
    proxies: ["socks5://127.0.0.1:40001", "socks5://127.0.0.1:40002", "socks5://127.0.0.1:40003"],
    now: () => now,
    ...extra,
  })
  return { pool, advance: (ms: number) => (now += ms), now: () => now }
}

describe("EgressPool selection and health tracking", () => {
  test("prefers the worker with the fewest active streams", () => {
    const { pool } = makePool()
    const a = pool.acquireWorker()!
    expect(a.proxyUrl).toBe("socks5://127.0.0.1:40001")
    pool.beginStream(a)
    const b = pool.acquireWorker()!
    expect(b.proxyUrl).toBe("socks5://127.0.0.1:40002")
    pool.beginStream(b)
    pool.beginStream(b)
    const c = pool.acquireWorker()!
    expect(c.proxyUrl).toBe("socks5://127.0.0.1:40003")
    expect(pool.workers.map((w) => w.activeStreams)).toEqual([1, 2, 0])
    pool.endStream(b)
    expect(b.activeStreams).toBe(1)
    pool.endStream(b)
    expect(b.activeStreams).toBe(0)
  })

  test("429 puts only that worker on a configurable cooldown and retries pick another", () => {
    const { pool, advance } = makePool({ cooldown429Ms: 5_000 })
    const a = pool.acquireWorker()!
    pool.reportFailure(a, 429)
    expect(a.cooldownUntil).toBe(1_000_000 + 5_000)
    expect(a.consecutiveFailures).toBe(1)
    const b = pool.acquireWorker([a])
    expect(b!.id).not.toBe(a.id)
    advance(5_001)
    expect(pool.acquireWorker()!.id).toBe(a.id)
  })

  test("when all workers are cooling down, picks the one expiring soonest", () => {
    let now = 10_000
    const pool = new EgressPool({
      proxies: ["socks5://127.0.0.1:40001", "socks5://127.0.0.1:40002", "socks5://127.0.0.1:40003"],
      now: () => now,
      cooldown429Ms: 90_000,
      cooldown403Ms: 30_000,
    })
    const [a, b, c] = pool.workers
    pool.reportFailure(a, 429)
    pool.reportFailure(b, 403)
    pool.reportFailure(c, 429)
    expect(pool.acquireWorker()!.id).toBe(b.id)
    now += 30_000
    expect(pool.acquireWorker()!.id).toBe(b.id)
    now += 60_001
    expect(pool.acquireWorker()!.id).toBe(a.id)
  })

  test("403 cooldown is 30s and two distinct workers trigger captureSignature once", async () => {
    let captures = 0
    const { pool } = makePool({ captureSignature: async () => { captures++ } })
    const [a, b, c] = pool.workers
    // Same worker twice is not "two distinct workers".
    pool.reportFailure(a, 403)
    await pool.waitForCapture()
    pool.reportFailure(a, 403)
    await pool.waitForCapture()
    expect(captures).toBe(0)
    expect(a.cooldownUntil).toBe(1_000_000 + 30_000)
    // A different worker returns 403 -> signature refresh kicks off.
    pool.reportFailure(b, 403)
    await pool.waitForCapture()
    expect(captures).toBe(1)
    // Reset the streak with a success before testing a fresh pair.
    pool.reportSuccess(c)
    pool.reportFailure(a, 403)
    pool.reportFailure(b, 403)
    await pool.waitForCapture()
    expect(captures).toBe(2)
  })

  test("429 background rotation waits until the worker has zero active streams", async () => {
    const rotated: string[] = []
    const { pool } = makePool({
      rotateWorker: async (w: any) => {
        rotated.push(w.id)
      },
    })
    const a = pool.acquireWorker()!
    pool.beginStream(a)
    pool.beginStream(a)
    pool.reportFailure(a, 429)
    await Promise.resolve()
    expect(rotated).toEqual([])
    expect(a.pendingRotation).toBe(true)
    pool.endStream(a)
    await Promise.resolve()
    expect(rotated).toEqual([])
    expect(a.pendingRotation).toBe(true)
    pool.endStream(a)
    await pool.waitForRotations()
    expect(rotated).toEqual([a.id])
    expect(a.activeStreams).toBe(0)
    expect(a.pendingRotation).toBe(false)
  })

  test("getStatus reports active streams, cooldowns, and exit addresses", () => {
    const { pool, advance } = makePool({ cooldown429Ms: 90_000 })
    const worker = pool.workers[0]
    pool.beginStream(worker)
    worker.exitIpv4 = "104.28.1.2"
    worker.exitIpv6 = "2606:4700:110::2"
    pool.reportFailure(pool.workers[1], 429)
    advance(10_000)
    const status = pool.getStatus()
    const s0 = status.find((s) => s.proxyUrl === worker.proxyUrl)!
    expect(s0.activeStreams).toBe(1)
    expect(s0.cooldownRemaining).toBe(0)
    expect(s0.exitIpv4).toBe("104.28.1.2")
    expect(s0.exitIpv6).toBe("2606:4700:110::2")
    // One canonical spelling per field in /health/egress JSON.
    expect(Object.prototype.hasOwnProperty.call(s0, "exitIPv4")).toBe(false)
    expect(Object.prototype.hasOwnProperty.call(s0, "exitIPv6")).toBe(false)
    const s1 = status.find((s) => s.proxyUrl === "socks5://127.0.0.1:40002")!
    expect(s1.status).toBe("cooldown")
    expect(s1.cooldownRemaining).toBe(80_000)
    expect(s1.cooldownRemainingMs).toBe(80_000)
  })
})

describe("WARP pool config discovery", () => {
  test("prefers the loopback HTTP listener over the IPv6 SOCKS5 listener", () => {
    const parsed = parseWireproxyConfig(`
[HTTP]
BindAddress = 127.0.0.1:40001

[Socks5]
BindAddress = [2001:db8:abcd:1::1]:40001
`)
    expect(parsed).toMatchObject({
      protocol: "http",
      host: "127.0.0.1",
      port: 40001,
      url: "http://127.0.0.1:40001",
    })
  })

  test("parses wireproxy TOML listeners and interface IPv6", () => {
    const parsed = parseWireproxyConfig(`
[Interface]
Address = 172.16.0.2/32, 2606:4700:110:8a1e::1/128
PrivateKey = secret

[Peer]
PublicKey = peer
Endpoint = engage.cloudflareclient.com:2408

[Socks5]
BindAddress = 127.0.0.1:40001
`)
    expect(parsed).toMatchObject({
      protocol: "socks5",
      host: "127.0.0.1",
      port: 40001,
      url: "socks5://127.0.0.1:40001",
      hasIpv6: true,
    })
  })

  test("discovers generated warp-worker TOMLs and parses env lists", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "open-proxy-warp-"))
    try {
      writeFileSync(path.join(dir, "warp-worker-1.toml"), "[Socks5]\nBindAddress = 127.0.0.1:40001\n")
      writeFileSync(path.join(dir, "warp-worker-2.toml"), "[http]\nBindAddress = 127.0.0.1:40002\n")
      writeFileSync(path.join(dir, "notes.txt"), "ignore")
      const entries = resolveEgressEntries({ configDir: dir, env: {} })
      expect(entries.map((e) => e.url)).toEqual(["socks5://127.0.0.1:40001", "http://127.0.0.1:40002"])
      const envEntries = resolveEgressEntries({ env: { WARP_PROXIES: "http://127.0.0.1:40001, socks5://127.0.0.1:40002" } })
      expect(envEntries.map((e) => e.url)).toEqual(["http://127.0.0.1:40001", "socks5://127.0.0.1:40002"])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

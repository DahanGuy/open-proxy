#!/usr/bin/env bun
// Rotate ONE isolated WARP worker onto a fresh identity.
//
// Invoked by open-proxy as WARP_ROTATE_CMD after an idle worker hit 429. The
// proxy passes WIREPROXY_CONFIG, WARP_WORKER_ID and WARP_PROXY_URL. We register
// a new Cloudflare WARP device, rewrite that worker's TOML with the same
// listener port, restart only that wireproxy process, and exit.
//
//   bun scripts/rotate-worker.ts            # uses the env open-proxy sets
//   WIREPROXY_CONFIG=warp-pool/warp-worker-1.toml bun scripts/rotate-worker.ts
//
// Only this worker's profile changes: other workers and in-flight streams on
// them are untouched.
import fs from "node:fs"
import path from "node:path"
import { execFileSync, spawn } from "node:child_process"
import { parseWireproxyConfig } from "../src/egress-pool.ts"
import { registerWarpProfile, renderWireproxyConfig, registerWarpProfileWithWgcf } from "./setup-warp-pool.ts"

const log = (m: string) => console.error(`rotate-worker: ${m}`)

function whichSync(bin: string): string | null {
  if (bin.includes(path.sep) || bin.includes("/")) return fs.existsSync(bin) ? bin : null
  for (const dir of (process.env.PATH || "").split(path.delimiter)) {
    if (!dir) continue
    const candidate = path.join(dir, bin)
    try {
      fs.accessSync(candidate, fs.constants.X_OK)
      return candidate
    } catch {}
  }
  return null
}

// wireproxy holds the config file open, so the old process is identified by its
// command line rather than by port (a socket lookup needs lsof/ss and is racy).
function runningPids(configPath: string): number[] {
  try {
    const out = execFileSync("pgrep", ["-f", `wireproxy.*${configPath}`], { encoding: "utf8" })
    return out
      .split(/\r?\n/)
      .map((s) => Number(s.trim()))
      .filter((n) => Number.isInteger(n) && n > 0 && n !== process.pid)
  } catch {
    return []
  }
}

// Cloudflare's WARP registration API rate-limits bursts with `Error 1015`, and
// open-proxy calls us once per 429ing worker, all at once. Serialize across
// processes with a lock file and remember the last registration time so a wave
// of 429s rotates one worker per beat instead of all of them at once.
const REG_BEAT_MS = Number(process.env.WARP_ROTATE_BEAT_MS ?? 1500)
const LOCK_STALE_MS = 90_000

async function acquireRegistrationSlot(stateDir: string): Promise<() => void> {
  const lockFile = path.join(stateDir, "rotate.lock")
  const stampFile = path.join(stateDir, "last-rotate")
  const started = Date.now()
  for (;;) {
    try {
      fs.writeFileSync(lockFile, String(process.pid), { flag: "wx" })
      break
    } catch {
      if (Date.now() - started > 30_000) throw new Error("timed out waiting for another rotation to finish")
      try {
        if (Date.now() - fs.statSync(lockFile).mtimeMs > LOCK_STALE_MS) fs.rmSync(lockFile, { force: true })
      } catch {}
      await Bun.sleep(100)
    }
  }
  const release = () => {
    try { fs.rmSync(lockFile, { force: true }) } catch {}
  }
  try {
    const last = fs.existsSync(stampFile) ? Number(fs.readFileSync(stampFile, "utf8").trim()) : 0
    const wait = Number.isFinite(last) ? Math.max(0, REG_BEAT_MS - (Date.now() - last)) : 0
    if (wait > 0) await Bun.sleep(wait)
    fs.writeFileSync(stampFile, String(Date.now()))
  } catch {
    // Stamp bookkeeping is best-effort; never block a rotation on it.
  }
  return release
}

async function main() {
  const configPath = process.env.WIREPROXY_CONFIG
  if (!configPath) throw new Error("WIREPROXY_CONFIG is required")
  const absConfig = path.resolve(configPath)
  if (!fs.existsSync(absConfig)) throw new Error(`config not found: ${absConfig}`)

  const existing = parseWireproxyConfig(fs.readFileSync(absConfig, "utf8"))
  if (!existing) throw new Error(`could not parse existing wireproxy config: ${absConfig}`)
  const port = existing.port

  const release = await acquireRegistrationSlot(path.dirname(absConfig))
  let profile
  try {
    const wgcfBin = process.env.WGCF_BIN || whichSync("wgcf")
    if (wgcfBin) {
      try {
        profile = registerWarpProfileWithWgcf(wgcfBin)
      } catch (err) {
        log(`wgcf registration failed (${(err as Error).message}); retrying via API`)
      }
    }
    if (!profile) profile = await registerWarpProfile()
  } finally {
    release()
  }

  // Keep the worker's identity in the generated header stable across rotations.
  const workerIndex = Number((path.basename(absConfig).match(/(\d+)/) ?? [])[1] ?? 1) - 1
  const workerCount = fs.readdirSync(path.dirname(absConfig)).filter((f) => /^warp-worker-\d+\.toml$/.test(f)).length

  const text = renderWireproxyConfig({
    profile,
    socksPort: port,
    httpPort: port,
    workerIndex,
    workerCount: Math.max(workerCount, workerIndex + 1),
  })
  const tmp = `${absConfig}.tmp-${process.pid}`
  fs.writeFileSync(tmp, text, { mode: 0o600 })
  fs.renameSync(tmp, absConfig)
  try { fs.chmodSync(absConfig, 0o600) } catch {}

  const pids = runningPids(absConfig)
  for (const pid of pids) {
    try { process.kill(pid, "SIGTERM") } catch {}
  }
  // Wait for the old listener to release the port before starting the new one.
  for (let i = 0; i < 40 && runningPids(absConfig).length; i++) await Bun.sleep(100)

  const bin = process.env.WIREPROXY_BIN || whichSync("wireproxy")
  if (!bin) throw new Error("wireproxy not found on PATH (set WIREPROXY_BIN or install wireproxy)")
  const child = spawn(bin, ["-c", absConfig], {
    stdio: "ignore",
    detached: true,
    env: { ...process.env },
  })
  child.unref()
  log(`rotated ${path.basename(absConfig)} on port ${port} -> pid ${child.pid}`)
  console.log(`rotated ${path.basename(absConfig)} port=${port} pid=${child.pid}`)
}

main().catch((err) => {
  console.error(`rotate-worker: ${err?.message ?? err}`)
  process.exit(1)
})

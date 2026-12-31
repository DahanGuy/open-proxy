import { describe, test, expect } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import {
  deriveIpv6Address,
  renderWireproxyConfig,
  setupWarpPool,
  parseWgcfProfile,
  registerWarpProfile,
} from "../scripts/setup-warp-pool.ts"

describe("setup-warp-pool helper", () => {
  test("derives unique IPv6 addresses from a /64 prefix", () => {
    expect(deriveIpv6Address("2001:db8:abcd:1::/64", 0)).toBe("2001:db8:abcd:1::1")
    expect(deriveIpv6Address("2001:db8:abcd:1::/64", 4)).toBe("2001:db8:abcd:1::5")
  })

  test("renders wireproxy TOML with the WARP peer, HTTP loopback and optional IPv6 SOCKS5", () => {
    const profile = {
      privateKey: "priv",
      publicKey: "pub",
      endpoint: "engage.cloudflareclient.com:2408",
      addressV4: "172.16.0.2/32",
      addressV6: "2606:4700:110:8a1e::1/128",
    }
    const out = renderWireproxyConfig({
      profile,
      socksPort: 40001,
      ipv6BindAddress: "2001:db8:abcd:1::1",
      httpPort: 40001,
    })
    expect(out).toContain("[Interface]")
    expect(out).toContain("PrivateKey = priv")
    expect(out).toContain("Address = 172.16.0.2/32, 2606:4700:110:8a1e::1/128")
    expect(out).toContain("[Peer]")
    expect(out).toContain("PublicKey = pub")
    expect(out).toContain("[HTTP]")
    expect(out).toContain("BindAddress = 127.0.0.1:40001")
    expect(out).toContain("[Socks5]")
    expect(out).toContain("BindAddress = [2001:db8:abcd:1::1]:40001")

    const plain = renderWireproxyConfig({ profile, socksPort: 40002 })
    expect(plain).toContain("[HTTP]")
    expect(plain).toContain("BindAddress = 127.0.0.1:40002")
    expect(plain).not.toContain("[Socks5]")
  })

  test("uses the host string when the registration API returns an endpoint object", async () => {
    const api = (async () =>
      new Response(
        JSON.stringify({
          id: "dev-1",
          token: "tok",
          config: {
            interface: { addresses: { v4: "172.16.0.2", v6: "2606:4700:110:8a1e::1" } },
            peers: [
              {
                public_key: "peer-key",
                endpoint: {
                  v4: "162.159.192.9:0",
                  v6: "[2606:4700:d0::a29f:c009]:0",
                  host: "engage.cloudflareclient.com:2408",
                  ports: [2408, 500, 1701, 4500],
                },
              },
            ],
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      )) as unknown as typeof fetch
    const profile = await registerWarpProfile({ api, registrationUrl: "https://example.invalid/reg" })
    expect(profile.endpoint).toBe("engage.cloudflareclient.com:2408")
    expect(profile.endpoint).not.toContain("[object Object]")
  })

  test("parses a wgcf profile", () => {
    const p = parseWgcfProfile(`
[Interface]
PrivateKey = abc=
Address = 172.16.0.2/32
Address = 2606:4700:110:8a1e::1/128
DNS = 1.1.1.1
MTU = 1280

[Peer]
PublicKey = peer=
Endpoint = engage.cloudflareclient.com:2408
`)
    expect(p.privateKey).toBe("abc=")
    expect(p.addressV4).toBe("172.16.0.2/32")
    expect(p.addressV6).toBe("2606:4700:110:8a1e::1/128")
    expect(p.endpoint).toBe("engage.cloudflareclient.com:2408")
  })

  test("generates N independent configs on sequential ports with optional IPv6", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "open-proxy-setup-"))
    let regCalls = 0
    const api = (async (url: string | URL | Request, init?: RequestInit) => {
      if (init?.method === "POST") {
        regCalls++
        return new Response(
          JSON.stringify({
            id: `dev-${regCalls}`,
            token: "tok",
            config: {
              interface: {
                addresses: { v4: "172.16.0.2", v6: "2606:4700:110:8a1e::1" },
                private_key: `priv-${regCalls}`,
              },
              peers: [{ public_key: "peer-key", endpoint: "engage.cloudflareclient.com:2408" }],
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        )
      }
      return new Response("{}", { status: 200 })
    }) as unknown as typeof fetch
    try {
      const result = await setupWarpPool({
        count: 3,
        portStart: 40001,
        outDir: dir,
        ipv6Subnet: "2001:db8:abcd:1::/64",
        via: "api",
        api,
        log: () => {},
      })
      expect(regCalls).toBe(3)
      expect(result.files.length).toBe(3)
      expect(result.proxies).toEqual([
        "http://127.0.0.1:40001",
        "http://127.0.0.1:40002",
        "http://127.0.0.1:40003",
      ])
      const contents = result.files.map((f) => fs.readFileSync(f, "utf8"))
      expect(contents[0]).toContain("PrivateKey = priv-1")
      expect(contents[1]).toContain("PrivateKey = priv-2")
      expect(contents[2]).toContain("PrivateKey = priv-3")
      expect(contents[1]).toContain("[HTTP]\nBindAddress = 127.0.0.1:40002")
      expect(contents[1]).toContain("[Socks5]\nBindAddress = [2001:db8:abcd:1::2]:40002")
      const manifest = JSON.parse(fs.readFileSync(result.manifestFile, "utf8"))
      expect(manifest.workers.length).toBe(3)
      expect(manifest.WARP_PROXIES).toBe("http://127.0.0.1:40001,http://127.0.0.1:40002,http://127.0.0.1:40003")
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})

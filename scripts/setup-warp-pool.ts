#!/usr/bin/env bun
// Generate N isolated Cloudflare WARP WireGuard profiles + wireproxy TOML
// configs listening on sequential localhost ports (40001..4000N).
//
// Usage:
//   bun scripts/setup-warp-pool.ts
//   bun scripts/setup-warp-pool.ts --count 5 --port-start 40001
//   IPV6_SUBNET=2001:db8:abcd:1::/64 bun scripts/setup-warp-pool.ts --count 5
//   bun scripts/setup-warp-pool.ts --via wgcf      # use installed wgcf CLI
//   bun scripts/setup-warp-pool.ts --start         # spawn wireproxy workers
//
// Profiles are registered independently through Cloudflare's WARP registration
// API (or `wgcf register` / `wgcf generate` in a per-worker temp directory), so
// each worker gets its own WireGuard keypair, WARP address and exit identity.
// Nothing here touches a system-wide warp-cli / wg-quick interface: every
// worker is a userspace wireproxy endpoint.

import fs from "node:fs"
import path from "node:path"
import os from "node:os"
import { generateKeyPairSync, randomBytes } from "node:crypto"
import { execFileSync, spawn } from "node:child_process"
import { fileURLToPath, pathToFileURL } from "node:url"

export const DEFAULT_COUNT = 5
export const DEFAULT_PORT_START = 40001
export const DEFAULT_WARP_ENDPOINT = "engage.cloudflareclient.com:2408"
export const DEFAULT_WARP_PEER_KEY = "bmXOC+F1FxEMF9dyiK2H5/1SUtzH0JuVo51h2wPfgyo="
export const DEFAULT_REGISTRATION_URL = "https://api.cloudflareclient.com/v0a2158/reg"

export interface Keypair {
  publicKey: string
  privateKey: string
}

export interface WarpProfile {
  privateKey: string
  publicKey: string
  endpoint: string
  addressV4: string
  addressV6: string
  dns?: string
  mtu?: number
  reserved?: number[]
}

export interface WireproxyConfigOptions {
  profile: WarpProfile
  socksPort: number
  httpPort?: number
  socksBind?: string
  httpBind?: string
  ipv6BindAddress?: string
  workerIndex?: number
  workerCount?: number
}

export interface SetupOptions {
  count: number
  portStart: number
  outDir: string
  ipv6Subnet?: string
  via?: "api" | "wgcf"
  start?: boolean
  wireproxyBin?: string
  registrationUrl?: string
  api?: typeof fetch
  log?: (message: string) => void
}

function b64urlToB64(value: string): string {
  const b64 = value.replace(/-/g, "+").replace(/_/g, "/")
  return b64 + "=".repeat((4 - (b64.length % 4)) % 4)
}

/** Generate a Curve25519 WireGuard keypair using Node/Bun's native crypto. */
export function generateWireguardKeypair(): Keypair {
  const { publicKey, privateKey } = generateKeyPairSync("x25519")
  const pub = publicKey.export({ format: "jwk" }) as { x?: string }
  const priv = privateKey.export({ format: "jwk" }) as { d?: string }
  if (!pub.x || !priv.d) throw new Error("x25519 JWK export did not include key material")
  return {
    publicKey: b64urlToB64(pub.x),
    privateKey: b64urlToB64(priv.d),
  }
}

function parseIPv6(raw: string): bigint {
  let value = raw.trim().replace(/^\[|\]$/g, "")
  if (!value.includes(":")) throw new Error(`not an IPv6 address: ${raw}`)
  // Embedded IPv4 tail, e.g. ::ffff:192.0.2.1
  const v4 = value.match(/(\d{1,3}(?:\.\d{1,3}){3})$/)
  if (v4) {
    const parts = v4[1].split(".").map((p) => Number(p))
    if (parts.some((n) => !Number.isFinite(n) || n < 0 || n > 255)) throw new Error(`bad IPv6: ${raw}`)
    value =
      value.slice(0, -v4[1].length) +
      ((parts[0] << 8) | parts[1]).toString(16) +
      ":" +
      ((parts[2] << 8) | parts[3]).toString(16)
  }
  const halves = value.split("::")
  if (halves.length > 2) throw new Error(`bad IPv6: ${raw}`)
  const left = halves[0] ? halves[0].split(":") : []
  const right = halves.length === 2 && halves[1] ? halves[1].split(":") : []
  const missing = 8 - (left.length + right.length)
  if (halves.length === 1 && missing !== 0) throw new Error(`bad IPv6: ${raw}`)
  if (missing < 0) throw new Error(`bad IPv6: ${raw}`)
  const groups = [...left, ...Array(Math.max(0, missing)).fill("0"), ...right]
  let out = 0n
  for (const group of groups) {
    if (!/^[0-9a-fA-F]{1,4}$/.test(group)) throw new Error(`bad IPv6 group: ${group}`)
    out = (out << 16n) | BigInt(parseInt(group, 16))
  }
  return out
}

function formatIPv6(value: bigint): string {
  const groups: string[] = []
  for (let i = 7; i >= 0; i--) groups.push(((value >> BigInt(i * 16)) & 0xffffn).toString(16))
  // Compress the longest run of >=2 zero groups.
  let bestStart = -1
  let bestLen = 0
  for (let i = 0; i < 8; ) {
    if (groups[i] !== "0") {
      i++
      continue
    }
    let j = i
    while (j < 8 && groups[j] === "0") j++
    if (j - i > bestLen && j - i >= 2) {
      bestStart = i
      bestLen = j - i
    }
    i = j
  }
  if (bestStart === -1) return groups.join(":")
  const head = groups.slice(0, bestStart).join(":")
  const tail = groups.slice(bestStart + bestLen).join(":")
  return `${head}::${tail}`
}

/**
 * Derive a unique host address from an IPv6 prefix (typically a /64):
 * index 0 -> prefix::1, index 1 -> prefix::2, ...
 */
export function deriveIpv6Address(subnet: string, index: number): string {
  const raw = String(subnet ?? "").trim()
  if (!raw) throw new Error("empty IPv6 subnet")
  const [addrPart, prefixPart] = raw.includes("/") ? raw.split("/") : [raw, "64"]
  const prefix = Number(prefixPart)
  if (!Number.isInteger(prefix) || prefix < 0 || prefix > 128) {
    throw new Error(`invalid IPv6 prefix length: ${prefixPart}`)
  }
  const hostBits = 128n - BigInt(prefix)
  const network = parseIPv6(addrPart) & (~((1n << hostBits) - 1n) & ((1n << 128n) - 1n))
  const host = BigInt(index + 1)
  if (hostBits === 0n) return formatIPv6(network)
  if (host >= 1n << hostBits) throw new Error(`IPv6 subnet ${subnet} is too small for worker ${index + 1}`)
  return formatIPv6(network | host)
}

export function parseWgcfProfile(text: string): WarpProfile {
  let section = ""
  const values: Record<string, string> = {}
  const addressLines: string[] = []
  for (const rawLine of String(text ?? "").split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, "").trim()
    if (!line) continue
    const sec = line.match(/^\[([^\]]+)\]$/)
    if (sec) {
      section = sec[1].trim().toLowerCase()
      continue
    }
    const kv = line.match(/^([A-Za-z0-9_]+)\s*=\s*(.*)$/)
    if (!kv) continue
    const key = kv[1].toLowerCase()
    if (section === "interface" && key === "address") {
      addressLines.push(kv[2].trim())
      continue
    }
    values[`${section}.${key}`] = kv[2].trim()
  }
  const privateKey = values["interface.privatekey"]
  const publicKey = values["peer.publickey"]
  const endpoint = values["peer.endpoint"] || DEFAULT_WARP_ENDPOINT
  const addressRaw = addressLines.join(", ")
  const addresses = addressRaw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
  const v4 = addresses.find((a) => /^\d{1,3}(?:\.\d{1,3}){3}/.test(a)) || "172.16.0.2/32"
  const v6 = addresses.find((a) => a.includes(":")) || "2606:4700:110:8a1e::1/128"
  if (!privateKey || !publicKey) throw new Error("wgcf profile is missing WireGuard keys")
  const reservedRaw = values["interface.reserved"] || values["peer.reserved"]
  let reserved: number[] | undefined
  if (reservedRaw) {
    const nums = reservedRaw.replace(/[\[\]]/g, "").split(",").map((s) => Number(s.trim()))
    if (nums.length && nums.every((n) => Number.isInteger(n) && n >= 0 && n <= 255)) reserved = nums
  }
  return {
    privateKey,
    publicKey,
    endpoint,
    addressV4: v4.includes("/") ? v4 : `${v4}/32`,
    addressV6: v6.includes("/") ? v6 : `${v6}/128`,
    dns: values["interface.dns"] || "1.1.1.1",
    mtu: Number(values["interface.mtu"]) || 1280,
    reserved,
  }
}

/** Register one independent WARP device via Cloudflare's client API. */
export async function registerWarpProfile(options: {
  api?: typeof fetch
  registrationUrl?: string
} = {}): Promise<WarpProfile> {
  const fetchImpl = options.api ?? globalThis.fetch
  const keypair = generateWireguardKeypair()
  const url = options.registrationUrl || process.env.WARP_REGISTRATION_URL || DEFAULT_REGISTRATION_URL
  const headers = {
    "content-type": "application/json",
    accept: "application/json",
    "user-agent": "okhttp/3.12.1",
    "cf-client-version": "a-6.10-2158",
  }
  const body = {
    install_id: "",
    tos: new Date().toISOString(),
    key: keypair.publicKey,
    fcm_token: "",
    type: "Android",
    model: "PC",
    locale: "en_US",
  }
  const res = await fetchImpl(url, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(20_000),
  })
  if (!res.ok) {
    const detail = await res.text().catch(() => "")
    throw new Error(`WARP registration failed (${res.status})${detail ? `: ${detail.slice(0, 200)}` : ""}`)
  }
  const data = (await res.json()) as any
  if (data?.id && data?.token) {
    try {
      await fetchImpl(`${url.replace(/\/$/, "")}/${data.id}`, {
        method: "PATCH",
        headers: { ...headers, authorization: `Bearer ${data.token}` },
        body: JSON.stringify({ active: true }),
        signal: AbortSignal.timeout(10_000),
      })
    } catch {
      // Registration succeeded; enabling the device is best-effort.
    }
  }
  const iface = data?.config?.interface ?? {}
  const peer = data?.config?.peers?.[0] ?? {}
  const v4Raw = String(iface.addresses?.v4 ?? "172.16.0.2")
  const v6Raw = String(iface.addresses?.v6 ?? "2606:4700:110:8a1e::1")
  let reserved: number[] | undefined
  const clientId = data?.config?.client_id ?? data?.client_id
  if (Array.isArray(clientId) && clientId.length === 3) reserved = clientId.map(Number)
  else if (typeof clientId === "string" && clientId) {
    try {
      const bytes = Buffer.from(clientId.replace(/-/g, ""), "base64")
      if (bytes.length >= 3) reserved = Array.from(bytes.subarray(0, 3))
    } catch {}
  }
  // The registration API returns `endpoint` as an object like
  // { host: "engage.cloudflareclient.com:2408", v4, v6, ports }, while older
  // responses / wgcf use a plain "host:port" string. Never stringify the object
  // (that produced "Endpoint = [object Object]" in generated TOMLs).
  const rawEndpoint = peer.endpoint
  const endpoint =
    typeof rawEndpoint === "string"
      ? rawEndpoint
      : String(rawEndpoint?.host || rawEndpoint?.v4 || rawEndpoint?.v6 || DEFAULT_WARP_ENDPOINT)
  return {
    privateKey: String(iface.private_key || keypair.privateKey),
    publicKey: String(peer.public_key || DEFAULT_WARP_PEER_KEY),
    endpoint,
    addressV4: v4Raw.includes("/") ? v4Raw : `${v4Raw}/32`,
    addressV6: v6Raw.includes("/") ? v6Raw : `${v6Raw}/128`,
    dns: String(iface.dns ?? "1.1.1.1"),
    mtu: Number(iface.mtu) || 1280,
    reserved,
  }
}

/** Register a profile through the locally installed `wgcf` CLI, isolated per worker. */
export function registerWarpProfileWithWgcf(wgcfBin = "wgcf"): WarpProfile {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "open-proxy-wgcf-"))
  try {
    execFileSync(wgcfBin, ["register", "--accept-tos"], { cwd: dir, stdio: "pipe", timeout: 45_000 })
    execFileSync(wgcfBin, ["generate"], { cwd: dir, stdio: "pipe", timeout: 45_000 })
    const candidates = ["wgcf-profile.conf", "wgcf-profile.conf.new"].map((f) => path.join(dir, f))
    const found = candidates.find((f) => fs.existsSync(f))
    if (!found) throw new Error("wgcf generate did not produce wgcf-profile.conf")
    return parseWgcfProfile(fs.readFileSync(found, "utf8"))
  } finally {
    try {
      fs.rmSync(dir, { recursive: true, force: true })
    } catch {}
  }
}

export function renderWireproxyConfig(opts: WireproxyConfigOptions): string {
  const { profile, socksPort, workerIndex = 0, workerCount = 1 } = opts
  // Bun's fetch() `proxy` option speaks HTTP CONNECT, not SOCKS5 (it rejects
  // socks5:// with UnsupportedProxyProtocol). The primary worker listener is
  // therefore HTTP; wireproxy still forwards the raw TLS bytes unchanged.
  const httpBind = opts.httpBind ?? opts.socksBind ?? `127.0.0.1:${socksPort}`
  const header = [
    `# open-proxy isolated WARP worker ${workerIndex + 1}/${workerCount}`,
    `# Generated by scripts/setup-warp-pool.ts - each worker has its own WireGuard`,
    `# keypair and wireproxy HTTP CONNECT listener. Do not use a global warp-cli interface.`,
  ]
  const lines: string[] = [...header]
  if (opts.ipv6BindAddress) {
    lines.push(`# IPv6_SUBNET BindAddress: [${opts.ipv6BindAddress}]:${opts.socksPort ?? socksPort}`)
  }
  lines.push(
    "",
    "[Interface]",
    `Address = ${profile.addressV4}, ${profile.addressV6}`,
    `PrivateKey = ${profile.privateKey}`,
    `DNS = ${profile.dns || "1.1.1.1"}`,
    `MTU = ${profile.mtu || 1280}`,
    "",
    "[Peer]",
    `PublicKey = ${profile.publicKey}`,
    "AllowedIPs = 0.0.0.0/0, ::/0",
    `Endpoint = ${profile.endpoint || DEFAULT_WARP_ENDPOINT}`,
    "PersistentKeepalive = 25",
    "",
    "[HTTP]",
    `BindAddress = ${httpBind}`,
  )
  if (opts.ipv6BindAddress) {
    // A second listener bound to the unique IPv6 address derived from
    // IPV6_SUBNET. Linux users should assign the address first, e.g.
    //   sudo ip -6 addr add <addr>/128 dev lo
    const socksBind = opts.socksBind ?? `[${opts.ipv6BindAddress}]:${socksPort}`
    lines.push("", "[Socks5]", `BindAddress = ${socksBind}`)
  }
  lines.push("")
  return lines.join("\n")
}

function parseArgs(argv: string[]): Partial<SetupOptions> & { help?: boolean } {
  const out: Partial<SetupOptions> & { help?: boolean } = {}
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    const next = () => {
      if (i + 1 >= argv.length) throw new Error(`${arg} requires a value`)
      return argv[++i]
    }
    if (arg === "--help" || arg === "-h") out.help = true
    else if (arg === "--count" || arg === "-n") out.count = Number(next())
    else if (arg === "--port-start") out.portStart = Number(next())
    else if (arg === "--dir" || arg === "--out") out.outDir = next()
    else if (arg === "--ipv6-subnet") out.ipv6Subnet = next()
    else if (arg === "--via") out.via = next() as "api" | "wgcf"
    else if (arg === "--start") out.start = true
    else if (arg === "--wireproxy") out.wireproxyBin = next()
    else if (arg.startsWith("--count=")) out.count = Number(arg.slice("--count=".length))
    else if (arg.startsWith("--port-start=")) out.portStart = Number(arg.slice("--port-start=".length))
    else if (arg.startsWith("--dir=")) out.outDir = arg.slice("--dir=".length)
    else if (arg.startsWith("--ipv6-subnet=")) out.ipv6Subnet = arg.slice("--ipv6-subnet=".length)
    else if (arg.startsWith("--via=")) out.via = arg.slice("--via=".length) as "api" | "wgcf"
  }
  return out
}

function whichSync(bin: string): string | null {
  if (bin.includes(path.sep) || bin.includes("/") || bin.includes("\\")) return fs.existsSync(bin) ? bin : null
  const pathEnv = process.env.PATH || ""
  const exts = process.platform === "win32" ? [".exe", ".cmd", ".bat", ""] : [""]
  for (const dir of pathEnv.split(path.delimiter)) {
    if (!dir) continue
    for (const ext of exts) {
      const candidate = path.join(dir, bin + ext)
      try {
        fs.accessSync(candidate, fs.constants.X_OK)
        return candidate
      } catch {}
    }
  }
  return null
}

export async function setupWarpPool(options: SetupOptions): Promise<{ files: string[]; manifestFile: string; proxies: string[] }> {
  const count = Math.max(1, Math.floor(options.count || DEFAULT_COUNT))
  const portStart = Math.max(1, Math.floor(options.portStart || DEFAULT_PORT_START))
  const outDir = path.resolve(options.outDir || process.env.WARP_POOL_DIR || path.join(process.cwd(), "warp-pool"))
  const log = options.log ?? ((m: string) => console.log(m))
  const ipv6Subnet = options.ipv6Subnet ?? process.env.IPV6_SUBNET ?? ""
  const via = options.via ?? ((process.env.WARP_SETUP_VIA as "api" | "wgcf" | undefined) || (whichSync("wgcf") ? "wgcf" : "api"))
  fs.mkdirSync(outDir, { recursive: true })
  // Do not leak old worker configs when regenerating a smaller pool.
  for (const old of fs.readdirSync(outDir)) {
    if (/^warp-worker-\d+\.toml$/.test(old)) {
      try {
        fs.rmSync(path.join(outDir, old))
      } catch {}
    }
  }

  const files: string[] = []
  const proxies: string[] = []
  const workers: any[] = []
  for (let i = 0; i < count; i++) {
    const port = portStart + i
    let profile: WarpProfile
    if (via === "wgcf") {
      try {
        profile = registerWarpProfileWithWgcf(process.env.WGCF_BIN || "wgcf")
      } catch (err) {
        log(`worker ${i + 1}: wgcf failed (${(err as Error).message}); falling back to WARP registration API`)
        profile = await registerWarpProfile({ api: options.api, registrationUrl: options.registrationUrl })
      }
    } else {
      profile = await registerWarpProfile({ api: options.api, registrationUrl: options.registrationUrl })
    }
    let ipv6BindAddress: string | undefined
    if (ipv6Subnet) ipv6BindAddress = deriveIpv6Address(ipv6Subnet, i)
    const configText = renderWireproxyConfig({
      profile,
      socksPort: port,
      httpPort: port,
      ipv6BindAddress,
      workerIndex: i,
      workerCount: count,
    })
    const file = path.join(outDir, `warp-worker-${i + 1}.toml`)
    fs.writeFileSync(file, configText, { mode: 0o600 })
    try {
      fs.chmodSync(file, 0o600)
    } catch {}
    files.push(file)
    const proxyUrl = `http://127.0.0.1:${port}`
    proxies.push(proxyUrl)
    workers.push({
      index: i + 1,
      id: `warp-${i + 1}`,
      port,
      proxyUrl,
      config: file,
      ipv6BindAddress,
      ipv6SocksProxyUrl: ipv6BindAddress ? `socks5://[${ipv6BindAddress}]:${port}` : undefined,
    })
    log(`created ${file} (http://127.0.0.1:${port}${ipv6BindAddress ? `, ipv6 socks5://[${ipv6BindAddress}]:${port}` : ""})`)
  }

  const manifestFile = path.join(outDir, "warp-pool.json")
  const manifest = {
    generatedAt: new Date().toISOString(),
    count,
    portStart,
    ipv6Subnet: ipv6Subnet || null,
    proxies,
    WARP_PROXIES: proxies.join(","),
    workers,
  }
  fs.writeFileSync(manifestFile, JSON.stringify(manifest, null, 2) + "\n", { mode: 0o600 })
  log("")
  log("Add this to .env (or export it) before starting open-proxy:")
  log(`  WARP_PROXIES=${proxies.join(",")}`)
  if (ipv6Subnet) {
    log("")
    log("IPV6_SUBNET is enabled (secondary SOCKS5 listeners). On Linux assign each derived address to loopback:")
    for (const w of workers) log(`  sudo ip -6 addr add ${w.ipv6BindAddress}/128 dev lo`)
  }

  if (options.start) {
    const bin = options.wireproxyBin || process.env.WIREPROXY_BIN || whichSync("wireproxy")
    if (!bin) {
      log("wireproxy not found on PATH; skipped --start (install wireproxy or pass --wireproxy <path>)")
    } else {
      for (const file of files) {
        const child = spawn(bin, ["-c", file], {
          stdio: "ignore",
          detached: true,
          env: { ...process.env },
          windowsHide: true,
        })
        child.unref()
        // rotate-worker.ts reads this pidfile to stop/replace exactly this worker
        // (the only reliable lookup on Windows, where `pgrep` does not exist).
        try {
          fs.writeFileSync(`${file}.pid`, String(child.pid))
        } catch {}
        log(`started wireproxy ${bin} -c ${file} (pid ${child.pid})`)
      }
    }
  }
  return { files, manifestFile, proxies }
}

async function main(): Promise<void> {
  const parsed = parseArgs(process.argv.slice(2))
  if (parsed.help) {
    console.log(`Usage: bun scripts/setup-warp-pool.ts [options]

Options:
  --count, -n <N>          Number of isolated WARP workers (default ${DEFAULT_COUNT} / WARP_POOL_SIZE)
  --port-start <port>      First localhost proxy port (default ${DEFAULT_PORT_START} / WARP_PORT_START)
  --dir <path>             Config output directory (default ./warp-pool / WARP_POOL_DIR)
  --ipv6-subnet <cidr>     Optional IPv6 /64 prefix (also IPV6_SUBNET env)
  --via <api|wgcf>         Registration method (default: wgcf if installed, else API)
  --start                  Spawn wireproxy processes after generating configs
  --wireproxy <path>       wireproxy binary used by --start
`)
    return
  }
  const envCount = process.env.WARP_POOL_SIZE || process.env.WARP_WORKERS
  const envPort = process.env.WARP_PORT_START
  await setupWarpPool({
    count: parsed.count ?? (envCount ? Number(envCount) : DEFAULT_COUNT),
    portStart: parsed.portStart ?? (envPort ? Number(envPort) : DEFAULT_PORT_START),
    outDir: parsed.outDir ?? process.env.WARP_POOL_DIR ?? path.join(process.cwd(), "warp-pool"),
    ipv6Subnet: parsed.ipv6Subnet ?? process.env.IPV6_SUBNET,
    via: parsed.via,
    start: parsed.start,
    wireproxyBin: parsed.wireproxyBin,
  })
}

const isCli = process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url
if (isCli) {
  main().catch((err) => {
    console.error(`setup-warp-pool: ${err?.message ?? err}`)
    process.exit(1)
  })
}

// Keep randomBytes referenced for environments that tree-shake; not required.
void randomBytes

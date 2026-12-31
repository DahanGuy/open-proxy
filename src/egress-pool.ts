// Isolated WARP egress pool.
//
// Each worker is a local `wireproxy` endpoint (SOCKS5 or HTTP CONNECT). The
// proxy never touches a global `warp-cli` interface: rotating one worker cannot
// tear down an SSE stream that is still in flight through another one.

import fs from "node:fs"
import path from "node:path"

export const DEFAULT_COOLDOWN_429_MS = 90_000
export const DEFAULT_COOLDOWN_403_MS = 30_000
export const DEFAULT_COOLDOWN_NETWORK_MS = 15_000
export const DEFAULT_EXIT_CACHE_MS = 60_000
export const DEFAULT_EXIT_PROBE_URL = "https://cloudflare.com/cdn-cgi/trace"

export interface EgressProxyEntry {
  url: string
  id?: string
  configPath?: string
  bindAddress?: string
  ipv6?: string
}

export interface EgressWorker {
  id: string
  proxyUrl: string
  /** Alias of proxyUrl, handy for callers that just call it `url`. */
  url: string
  activeStreams: number
  cooldownUntil: number
  consecutiveFailures: number
  totalRequests: number
  totalFailures: number
  lastFailureStatus: number | string | null
  lastFailureAt: number
  lastSuccessAt: number
  lastSelectedAt: number
  pendingRotation: boolean
  rotating: boolean
  /** Per-model 429 cooldowns: a spent free-tier bucket is per (exit IP, model). */
  modelCooldowns: Map<string, number>
  configPath?: string
  bindAddress?: string
  ipv6?: string
  exitIpv4?: string
  exitIpv6?: string
  exitLocation?: string
  exitColo?: string
  exitWarp?: string
  exitCheckedAt: number
  exitError?: string
}

export interface EgressWorkerStatus {
  id: string
  proxyUrl: string
  url: string
  status: "healthy" | "active" | "cooldown" | "rotating"
  available: boolean
  activeStreams: number
  cooldownUntil: number
  cooldownRemaining: number
  cooldownRemainingMs: number
  consecutiveFailures: number
  totalRequests: number
  totalFailures: number
  lastFailureStatus: number | string | null
  lastFailureAt: number
  lastSuccessAt: number
  pendingRotation: boolean
  rotating: boolean
  coolingModels: string[]
  exitIpv4: string | null
  exitIpv6: string | null
  exitLocation?: string
  exitColo?: string
  exitWarp?: string
  exitCheckedAt: number
  exitError?: string
  configPath?: string
  bindAddress?: string
}

export type RotationHandler = (worker: EgressWorker) => void | Promise<void>
export type CaptureHandler = () => void | Promise<void>

export interface EgressPoolOptions {
  proxies?: string | Array<string | EgressProxyEntry>
  configDir?: string
  env?: Record<string, string | undefined>
  cooldown429Ms?: number
  cooldown403Ms?: number
  cooldownNetworkMs?: number
  rotateWorker?: RotationHandler
  onRotateWorker?: RotationHandler
  captureSignature?: CaptureHandler
  onCaptureSignature?: CaptureHandler
  now?: () => number
  log?: (message: string) => void
  exitCacheMs?: number
  exitProbeTimeoutMs?: number
  exitProbeUrl?: string
}

function positiveNumber(value: unknown, fallback: number): number {
  const n = Number(value)
  return Number.isFinite(n) && n >= 0 ? n : fallback
}

function envNumber(env: Record<string, string | undefined>, names: string[], fallback: number): number {
  for (const name of names) {
    const raw = env[name]
    if (raw != null && raw !== "") {
      const n = Number(raw)
      if (Number.isFinite(n) && n >= 0) return n
    }
  }
  return fallback
}

export function normalizeProxyUrl(raw: string): string | null {
  let value = String(raw ?? "").trim()
  if (!value) return null
  if (value.startsWith("#")) return null
  // `12345` or `127.0.0.1:40001` is a local SOCKS5 worker.
  if (/^\d+$/.test(value)) value = `socks5://127.0.0.1:${value}`
  else if (/^\[?[0-9a-fA-F:]+\]?:\d+$/.test(value)) value = `socks5://${value}`
  else if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(value)) {
    if (/^[^/\s]+:\d+$/.test(value)) value = `socks5://${value}`
    else return null
  }
  if (value.startsWith("socks://")) value = `socks5://${value.slice("socks://".length)}`
  try {
    const u = new URL(value)
    if (!u.hostname || !u.port) return null
    if (!["socks5:", "socks5h:", "socks4:", "socks4a:", "http:", "https:"].includes(u.protocol)) return null
    return u.href.replace(/\/$/, "")
  } catch {
    return null
  }
}

// Accepts comma/whitespace/newline separated lists as well as an already
// split array. Deduplicates while preserving operator order.
export function parseProxyList(input: string | Iterable<string> | undefined | null): string[] {
  if (input == null) return []
  let chunks: unknown[]
  if (typeof input === "string") {
    const trimmed = input.trim()
    if (trimmed.startsWith("[")) {
      try {
        const parsed = JSON.parse(trimmed)
        if (Array.isArray(parsed)) chunks = parsed
        else chunks = [input]
      } catch {
        chunks = [input]
      }
    } else {
      chunks = [input]
    }
  } else {
    chunks = Array.from(input)
  }
  const out: string[] = []
  const seen = new Set<string>()
  const visit = (value: unknown) => {
    if (value == null) return
    if (typeof value === "object" && !Array.isArray(value)) {
      const obj = value as { url?: string; proxyUrl?: string }
      const url = normalizeProxyUrl(String(obj.url ?? obj.proxyUrl ?? ""))
      if (url && !seen.has(url)) {
        seen.add(url)
        out.push(url)
      }
      return
    }
    const text = String(value)
    // Strip JSON punctuation/quotes when an env list was pasted as a JSON-ish array.
    for (const part of text.split(/[\s,;]+/)) {
      const cleaned = part.replace(/^[\[\]"]+|[\[\]"]+$/g, "")
      const url = normalizeProxyUrl(cleaned)
      if (!url || seen.has(url)) continue
      seen.add(url)
      out.push(url)
    }
  }
  for (const chunk of chunks) {
    if (Array.isArray(chunk)) {
      for (const item of chunk) visit(item)
    } else visit(chunk)
  }
  return out
}

function parseBindAddressToken(raw: string): string | null {
  let value = raw.trim().replace(/^["']|["']$/g, "")
  if (!value) return null
  // Strip trailing /prefix (interface address) from a wireproxy bind value.
  value = value.replace(/\/(?:32|128)$/, "")
  if (/^\d+$/.test(value)) return `127.0.0.1:${value}`
  if (/^:\d+$/.test(value)) return `127.0.0.1${value}`
  if (!value.includes(":") || /^[0-9a-fA-F:]+$/.test(value)) return null
  if (!/^\[?[0-9a-fA-F:.]+\]?:\d+$/.test(value)) return null
  return value
}

export interface ParsedWireproxyConfig {
  protocol: "socks5" | "http"
  host: string
  port: number
  bindAddress: string
  url: string
  interfaceAddresses: string[]
  hasIpv6: boolean
}

export function parseWireproxyConfig(text: string): ParsedWireproxyConfig | null {
  let section = ""
  let socksBind: string | null = null
  let httpBind: string | null = null
  let topBind: string | null = null
  let interfaceAddress = ""
  for (const rawLine of String(text ?? "").split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, "").trim()
    if (!line) continue
    const sectionMatch = line.match(/^\[([^\]]+)\]$/)
    if (sectionMatch) {
      section = sectionMatch[1].trim().toLowerCase()
      continue
    }
    const kv = line.match(/^([A-Za-z0-9_-]+)\s*=\s*(.*)$/)
    if (!kv) continue
    const key = kv[1].toLowerCase()
    let value = kv[2].trim()
    if (key === "bindaddress" || key === "bind_address" || key === "listen") {
      if (section === "socks5" || section === "socks") socksBind = value
      else if (section === "http" || section === "https") httpBind = value
      else if (!section) topBind = value
    } else if (key === "address" && section === "interface") {
      interfaceAddress = value
    }
  }
  // Prefer a loopback listener (that is what local clients/Bun can reach), and
  // among loopback listeners prefer HTTP CONNECT (Bun's fetch proxy protocol).
  const isLoopbackBind = (raw: string | null) => {
    for (const token of (raw ?? "").split(",")) {
      const parsed = parseBindAddressToken(token)
      if (parsed && /^(?:127\.|localhost:|\[::1\]:)/.test(parsed)) return true
    }
    return false
  }
  let protocol: "socks5" | "http"
  let bindRaw: string | null
  if (httpBind && (isLoopbackBind(httpBind) || !isLoopbackBind(socksBind))) {
    protocol = "http"
    bindRaw = httpBind
  } else if (socksBind) {
    protocol = "socks5"
    bindRaw = socksBind
  } else if (httpBind) {
    protocol = "http"
    bindRaw = httpBind
  } else {
    protocol = "socks5"
    bindRaw = topBind
  }
  if (!bindRaw) return null
  // BindAddress in TOML may be quoted and may be a comma list; the first token
  // with a port is the listener.
  let bind: string | null = null
  for (const token of bindRaw.split(",")) {
    if (token.includes("=")) continue
    bind = parseBindAddressToken(token)
    if (bind) break
  }
  if (!bind) return null
  // 0.0.0.0 is valid in a wireproxy config, but clients connect over loopback.
  if (bind.startsWith("0.0.0.0:")) bind = `127.0.0.1:${bind.slice("0.0.0.0:".length)}`
  if (bind.startsWith("[::]:")) bind = `127.0.0.1:${bind.slice("[::]:".length)}`
  let parsed: URL
  try {
    parsed = new URL(`${protocol}://${bind}`)
  } catch {
    return null
  }
  if (!parsed.port) return null
  const host = parsed.hostname.replace(/^\[|\]$/g, "")
  const port = Number(parsed.port)
  const interfaceAddresses = interfaceAddress
    .split(",")
    .map((s) => s.trim().replace(/^["']|["']$/g, ""))
    .filter(Boolean)
  return {
    protocol,
    host,
    port,
    bindAddress: `${host.includes(":") ? `[${host}]` : host}:${port}`,
    url: `${protocol}://${host.includes(":") ? `[${host}]` : host}:${port}`,
    interfaceAddresses,
    hasIpv6: interfaceAddresses.some((a) => a.includes(":")),
  }
}

export function discoverWireproxyConfigs(configDir: string): EgressProxyEntry[] {
  const dir = path.resolve(configDir)
  let names: string[]
  try {
    names = fs
      .readdirSync(dir)
      .filter((name) => /\.(toml|conf)$/i.test(name) && /wireproxy|warp|worker/i.test(name))
      .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))
  } catch {
    return []
  }
  const entries: EgressProxyEntry[] = []
  const seen = new Set<string>()
  for (const name of names) {
    const file = path.join(dir, name)
    try {
      const parsed = parseWireproxyConfig(fs.readFileSync(file, "utf8"))
      if (!parsed || seen.has(parsed.url)) continue
      seen.add(parsed.url)
      entries.push({
        url: parsed.url,
        configPath: file,
        bindAddress: parsed.bindAddress,
        ipv6: parsed.interfaceAddresses.find((a) => a.includes(":")),
      })
    } catch {
      // Ignore unreadable or unrelated files; the next worker may still work.
    }
  }
  return entries
}

function normalizeEntries(
  input: string | Array<string | EgressProxyEntry> | undefined | null,
): EgressProxyEntry[] {
  if (input == null) return []
  const items = Array.isArray(input) ? input : [input]
  const out: EgressProxyEntry[] = []
  const seen = new Set<string>()
  for (const item of items) {
    if (item && typeof item === "object") {
      const raw = item.url || item.id || ""
      const url = normalizeProxyUrl(String(raw))
      if (!url || seen.has(url)) continue
      seen.add(url)
      out.push({ ...item, url })
    } else {
      for (const url of parseProxyList(String(item))) {
        if (seen.has(url)) continue
        seen.add(url)
        out.push({ url })
      }
    }
  }
  return out
}

export function resolveEgressEntries(
  options: Pick<EgressPoolOptions, "proxies" | "configDir" | "env"> = {},
): EgressProxyEntry[] {
  const env = options.env ?? process.env
  const configDir =
    options.configDir ??
    env.WIREPROXY_CONFIG_DIR ??
    env.OPEN_PROXY_WIREPROXY_DIR ??
    env.WARP_POOL_DIR ??
    path.join(process.cwd(), "warp-pool")
  // Explicit URLs carry no config file, but per-worker rotation needs one. Match
  // each URL against the generated TOMLs so `WARP_PROXIES=…` keeps rotation
  // working instead of handing WARP_ROTATE_CMD an empty WIREPROXY_CONFIG.
  const discovered = discoverWireproxyConfigs(configDir)
  const attachConfigPaths = (entries: EgressProxyEntry[]): EgressProxyEntry[] => {
    if (entries.every((e) => e.configPath)) return entries
    const byUrl = new Map(discovered.map((e) => [e.url, e]))
    return entries.map((e) => {
      const match = byUrl.get(e.url)
      return match ? { ...match, ...e, configPath: e.configPath ?? match.configPath } : e
    })
  }
  if (options.proxies !== undefined) return attachConfigPaths(normalizeEntries(options.proxies))
  const fromEnv =
    env.WARP_PROXIES ??
    env.OPEN_PROXY_WARP_PROXIES ??
    env.WARP_PROXY_URLS ??
    env.EGRESS_PROXIES
  if (fromEnv && String(fromEnv).trim()) return attachConfigPaths(normalizeEntries(String(fromEnv)))
  if (discovered.length) return discovered
  // No generated TOMLs on disk yet: synthesize the default sequential
  // wireproxy endpoints when a pool size was requested via env.
  const sizeRaw = env.WARP_POOL_SIZE ?? env.WARP_WORKERS ?? env.WARP_PROXY_COUNT
  const size = Number(sizeRaw)
  if (Number.isInteger(size) && size > 0) {
    const startRaw = env.WARP_PORT_START ?? env.WIREPROXY_PORT_START
    const start = Number(startRaw)
    const portStart = Number.isInteger(start) && start > 0 ? start : 40001
    return Array.from({ length: size }, (_, i) => ({
      url: `http://127.0.0.1:${portStart + i}`,
    }))
  }
  return []
}

export class EgressPool {
  workers: EgressWorker[]
  cooldown429Ms: number
  cooldown403Ms: number
  cooldownNetworkMs: number
  rotateWorker?: RotationHandler
  captureSignature?: CaptureHandler
  exitCacheMs: number
  exitProbeTimeoutMs: number
  exitProbeUrl: string
  now: () => number
  log: (message: string) => void

  private last403WorkerId: string | null
  private lastFailureCode: number
  private capturePromise: Promise<void> | null
  private rotationPromises: Map<string, Promise<void>>
  private pendingRotations: Set<Promise<void>>

  constructor(options: EgressPoolOptions | Array<string | EgressProxyEntry> | string = {}) {
    const opts: EgressPoolOptions =
      typeof options === "string" || Array.isArray(options) ? { proxies: options } : (options ?? {})
    const env = opts.env ?? process.env
    this.now = opts.now ?? (() => Date.now())
    this.log = opts.log ?? (() => {})
    this.cooldown429Ms = positiveNumber(
      opts.cooldown429Ms ?? envNumber(env, ["WARP_COOLDOWN_429_MS", "EGRESS_COOLDOWN_429_MS"], DEFAULT_COOLDOWN_429_MS),
      DEFAULT_COOLDOWN_429_MS,
    )
    this.cooldown403Ms = positiveNumber(
      opts.cooldown403Ms ?? envNumber(env, ["WARP_COOLDOWN_403_MS", "EGRESS_COOLDOWN_403_MS"], DEFAULT_COOLDOWN_403_MS),
      DEFAULT_COOLDOWN_403_MS,
    )
    this.cooldownNetworkMs = positiveNumber(
      opts.cooldownNetworkMs ??
        envNumber(env, ["WARP_COOLDOWN_NETWORK_MS", "EGRESS_COOLDOWN_NETWORK_MS"], DEFAULT_COOLDOWN_NETWORK_MS),
      DEFAULT_COOLDOWN_NETWORK_MS,
    )
    this.rotateWorker = opts.rotateWorker ?? opts.onRotateWorker
    this.captureSignature = opts.captureSignature ?? opts.onCaptureSignature
    this.exitCacheMs = positiveNumber(
      opts.exitCacheMs ?? envNumber(env, ["WARP_EXIT_CACHE_MS", "EGRESS_EXIT_CACHE_MS"], DEFAULT_EXIT_CACHE_MS),
      DEFAULT_EXIT_CACHE_MS,
    )
    this.exitProbeTimeoutMs = positiveNumber(
      opts.exitProbeTimeoutMs ??
        envNumber(env, ["WARP_EXIT_TIMEOUT_MS", "EGRESS_EXIT_TIMEOUT_MS"], 5_000),
      5_000,
    )
    this.exitProbeUrl = opts.exitProbeUrl ?? env.WARP_EXIT_PROBE_URL ?? DEFAULT_EXIT_PROBE_URL
    this.last403WorkerId = null
    this.lastFailureCode = 0
    this.capturePromise = null
    this.rotationPromises = new Map()
    this.pendingRotations = new Set()

    const entries = resolveEgressEntries({
      proxies: opts.proxies,
      configDir: opts.configDir,
      env,
    })
    this.workers = entries.map((entry) => {
      const id = entry.id || entry.url
      return {
        id,
        proxyUrl: entry.url,
        url: entry.url,
        activeStreams: 0,
        cooldownUntil: 0,
        consecutiveFailures: 0,
        totalRequests: 0,
        totalFailures: 0,
        lastFailureStatus: null,
        lastFailureAt: 0,
        lastSuccessAt: 0,
        lastSelectedAt: 0,
        pendingRotation: false,
        rotating: false,
        modelCooldowns: new Map(),
        configPath: entry.configPath,
        bindAddress: entry.bindAddress,
        ipv6: entry.ipv6,
        exitCheckedAt: 0,
      }
    })
  }

  get size(): number {
    return this.workers.length
  }

  getWorker(ref: EgressWorker | string | null | undefined): EgressWorker | null {
    if (!ref) return null
    if (typeof ref === "object") {
      const found = this.workers.find((w) => w === ref)
      if (found) return found
      ref = ref.id ?? ref.proxyUrl ?? ref.url
    }
    const key = String(ref)
    return this.workers.find((w) => w.id === key || w.proxyUrl === key || w.url === key) ?? null
  }

  private normalizeExclude(
    exclude?: Set<string> | Array<string> | string | { exclude?: Set<string> | Array<string> | string; excludeIds?: Set<string> | Array<string> | string },
  ): Set<string> {
    if (!exclude) return new Set()
    let raw: unknown = exclude
    if (typeof exclude === "object" && !(exclude instanceof Set) && !Array.isArray(exclude)) {
      raw = (exclude as { exclude?: unknown; excludeIds?: unknown }).exclude ??
        (exclude as { excludeIds?: unknown }).excludeIds ?? []
    }
    if (raw instanceof Set) {
      return new Set(
        Array.from(raw, (item: any) =>
          item && typeof item === "object" ? String(item.id ?? item.proxyUrl ?? item.url ?? item) : String(item),
        ),
      )
    }
    if (Array.isArray(raw)) {
      return new Set(
        raw.map((item: any) =>
          item && typeof item === "object" ? String(item.id ?? item.proxyUrl ?? item.url ?? item) : String(item),
        ),
      )
    }
    if (raw && typeof raw === "object") {
      const obj = raw as any
      return new Set([obj.id, obj.proxyUrl, obj.url].filter(Boolean).map(String))
    }
    if (typeof raw === "string") return new Set([raw])
    return new Set()
  }

  private pickLeastLoaded(candidates: EgressWorker[]): EgressWorker | null {
    if (!candidates.length) return null
    let best = candidates[0]
    for (let i = 1; i < candidates.length; i++) {
      const candidate = candidates[i]
      if (candidate.activeStreams < best.activeStreams) best = candidate
    }
    return best
  }

  /**
   * Pick a healthy worker. Prefer the fewest active streams; skip workers that
   * are cooling down. If every worker is cooling down, pick the one whose
   * cooldown expires soonest.
   */
  acquireWorker(
    exclude?: Set<string> | Array<string> | string | { exclude?: Set<string> | Array<string> | string },
    model?: string,
  ): EgressWorker | null {
    if (!this.workers.length) return null
    const now = this.now()
    const excluded = this.normalizeExclude(exclude)
    const isExcluded = (w: EgressWorker) =>
      excluded.has(w.id) || excluded.has(w.proxyUrl) || excluded.has(w.url)
    // A 429 on the free tier is scoped to one (exit IP, model) bucket, so a
    // worker cooling down for model X is still healthy for every other model.
    const available = this.workers.filter(
      (w) => now >= Math.max(w.cooldownUntil, model ? (w.modelCooldowns.get(model) ?? 0) : 0),
    )
    if (available.length) {
      const fresh = available.filter((w) => !isExcluded(w))
      const pool = fresh.length ? fresh : available
      const chosen = this.pickLeastLoaded(pool)
      if (chosen) chosen.lastSelectedAt = now
      return chosen
    }
    // Everything is in cooldown. Still honour the exclusion list when possible
    // so a retry can land on the next-closest worker instead of the same one.
    const notExcluded = this.workers.filter((w) => !isExcluded(w))
    const pool = notExcluded.length ? notExcluded : this.workers
    const coolUntil = (w: EgressWorker) => Math.max(w.cooldownUntil, model ? (w.modelCooldowns.get(model) ?? 0) : 0)
    let soonest = pool[0]
    for (let i = 1; i < pool.length; i++) {
      if (coolUntil(pool[i]) < coolUntil(soonest)) soonest = pool[i]
    }
    if (soonest) soonest.lastSelectedAt = now
    return soonest
  }

  beginStream(workerOrId: EgressWorker | string): EgressWorker | null {
    const worker = this.getWorker(workerOrId)
    if (!worker) return null
    worker.activeStreams += 1
    return worker
  }

  endStream(workerOrId: EgressWorker | string): EgressWorker | null {
    const worker = this.getWorker(workerOrId)
    if (!worker) return null
    worker.activeStreams = Math.max(0, worker.activeStreams - 1)
    if (worker.activeStreams === 0 && worker.pendingRotation) this.maybeRotate(worker)
    return worker
  }

  // Aliases used by some callers / tests.
  acquire(
    exclude?: Set<string> | Array<string> | string | { exclude?: Set<string> | Array<string> | string },
  ): EgressWorker | null {
    return this.acquireWorker(exclude)
  }

  release(workerOrId: EgressWorker | string): EgressWorker | null {
    return this.endStream(workerOrId)
  }

  releaseWorker(workerOrId: EgressWorker | string): EgressWorker | null {
    return this.endStream(workerOrId)
  }

  acquireStreamWorker(workerOrId?: EgressWorker | string): EgressWorker | null {
    if (workerOrId) return this.beginStream(workerOrId)
    const worker = this.acquireWorker()
    return worker ? this.beginStream(worker) : null
  }

  reportSuccess(workerOrId: EgressWorker | string, model?: string): EgressWorker | null {
    const worker = this.getWorker(workerOrId)
    if (!worker) return null
    worker.consecutiveFailures = 0
    worker.cooldownUntil = 0
    if (model) worker.modelCooldowns.delete(model)
    worker.lastSuccessAt = this.now()
    this.last403WorkerId = null
    this.lastFailureCode = 0
    return worker
  }

  private maybeRotate(worker: EgressWorker): void {
    const rotate = this.rotateWorker
    if (!rotate) {
      worker.pendingRotation = false
      return
    }
    if (worker.activeStreams > 0 || worker.rotating || !worker.pendingRotation) return
    worker.pendingRotation = false
    worker.rotating = true
    let p: Promise<void>
    try {
      p = Promise.resolve(rotate(worker))
        .then(() => {
          // A rotation installs a fresh WARP identity, so the previous exit's
          // quota cooldowns no longer apply to this worker.
          worker.cooldownUntil = 0
          worker.consecutiveFailures = 0
          worker.modelCooldowns.clear()
        })
        .catch((err) => {
          this.log(`egress: worker rotation failed for ${worker.id}: ${err?.message ?? err}`)
        })
        .finally(() => {
          worker.rotating = false
          this.rotationPromises.delete(worker.id)
          this.pendingRotations.delete(p)
          if (worker.pendingRotation && worker.activeStreams === 0) this.maybeRotate(worker)
        })
    } catch (err) {
      worker.rotating = false
      this.log(`egress: worker rotation failed for ${worker.id}: ${(err as Error)?.message ?? err}`)
      return
    }
    this.rotationPromises.set(worker.id, p)
    this.pendingRotations.add(p)
  }

  private triggerCapture(): Promise<void> | null {
    const capture = this.captureSignature
    if (!capture) return null
    if (this.capturePromise) return this.capturePromise
    let p: Promise<void>
    try {
      p = Promise.resolve(capture()).then(() => undefined)
    } catch (err) {
      p = Promise.reject(err)
    }
    const tracked = p
      .catch((err) => {
        this.log(`egress: captureSignature failed: ${err?.message ?? err}`)
      })
      .finally(() => {
        if (this.capturePromise === tracked) this.capturePromise = null
      })
    this.capturePromise = tracked
    return tracked
  }

  /** Wait for an in-flight signature refresh (no-op when none is running). */
  async waitForCapture(): Promise<void> {
    if (this.capturePromise) await this.capturePromise
  }

  /** Test/diagnostic helper: wait for background rotations to settle. */
  async waitForRotations(): Promise<void> {
    while (this.pendingRotations.size) {
      await Promise.allSettled(Array.from(this.pendingRotations))
    }
  }

  reportFailure(
    workerOrId: EgressWorker | string,
    status: number | string | { status?: number | string; error?: string } = 0,
    options: { model?: string; retryAfterMs?: number } = {},
  ): EgressWorker | null {
    const worker = this.getWorker(workerOrId)
    if (!worker) return null
    const now = this.now()
    let code = 0
    if (typeof status === "number") code = status
    else if (typeof status === "string") {
      const n = Number(status)
      code = Number.isFinite(n) ? n : 0
    } else if (status && typeof status === "object") {
      const n = Number(status.status)
      if (Number.isFinite(n)) code = n
    }
    worker.consecutiveFailures += 1
    worker.totalFailures += 1
    worker.lastFailureStatus = code || (typeof status === "string" ? status : "network")
    worker.lastFailureAt = now

    if (code === 429) {
      const model = options.model
      if (model) {
        // Scoped to this (worker, model) bucket: another model on the same
        // exit is a different bucket and must not be cooled by this one.
        const window = options.retryAfterMs && options.retryAfterMs > 0
          ? Math.min(options.retryAfterMs, 6 * 3600_000)
          : this.cooldown429Ms
        const until = now + window
        if (until > (worker.modelCooldowns.get(model) ?? 0)) worker.modelCooldowns.set(model, until)
      } else {
        worker.cooldownUntil = Math.max(worker.cooldownUntil, now + this.cooldown429Ms)
      }
      this.last403WorkerId = null
      this.lastFailureCode = 429
      if (this.rotateWorker) {
        worker.pendingRotation = true
        this.maybeRotate(worker)
      }
    } else if (code === 403) {
      worker.cooldownUntil = Math.max(worker.cooldownUntil, now + this.cooldown403Ms)
      const previous = this.lastFailureCode === 403 ? this.last403WorkerId : null
      if (previous && previous !== worker.id) {
        // Two different workers refused consecutively: the captured harness
        // signature is likely stale. Refresh it before the next retry.
        this.triggerCapture()
      }
      this.last403WorkerId = worker.id
      this.lastFailureCode = 403
    } else {
      worker.cooldownUntil = Math.max(worker.cooldownUntil, now + this.cooldownNetworkMs)
      this.last403WorkerId = null
      this.lastFailureCode = 0
    }
    return worker
  }

  getStatus(now = this.now()): EgressWorkerStatus[] {
    return this.workers.map((w) => {
      const remaining = Math.max(0, w.cooldownUntil - now)
      const status: EgressWorkerStatus["status"] = w.rotating
        ? "rotating"
        : remaining > 0
          ? "cooldown"
          : w.activeStreams > 0
            ? "active"
            : "healthy"
      return {
        id: w.id,
        proxyUrl: w.proxyUrl,
        url: w.url,
        status,
        available: remaining === 0,
        activeStreams: w.activeStreams,
        cooldownUntil: w.cooldownUntil,
        cooldownRemaining: remaining,
        cooldownRemainingMs: remaining,
        consecutiveFailures: w.consecutiveFailures,
        totalRequests: w.totalRequests,
        totalFailures: w.totalFailures,
        lastFailureStatus: w.lastFailureStatus,
        lastFailureAt: w.lastFailureAt,
        lastSuccessAt: w.lastSuccessAt,
        pendingRotation: w.pendingRotation,
        rotating: w.rotating,
        coolingModels: [...w.modelCooldowns.entries()].filter(([, until]) => until > now).map(([m]) => m),
        exitIpv4: w.exitIpv4 ?? null,
        exitIpv6: w.exitIpv6 ?? null,
        exitLocation: w.exitLocation,
        exitColo: w.exitColo,
        exitWarp: w.exitWarp,
        exitCheckedAt: w.exitCheckedAt,
        ...(w.exitError ? { exitError: w.exitError } : {}),
        ...(w.configPath ? { configPath: w.configPath } : {}),
        ...(w.bindAddress ? { bindAddress: w.bindAddress } : {}),
      }
    })
  }

  status(now = this.now()): EgressWorkerStatus[] {
    return this.getStatus(now)
  }

  health(now = this.now()): EgressWorkerStatus[] {
    return this.getStatus(now)
  }

  /**
   * Query Cloudflare's trace endpoint through one worker's proxy tunnel to see
   * which exit address that worker currently uses. Results are cached per
   * worker so /health/egress does not hammer Cloudflare.
   */
  async probeExit(
    workerOrId: EgressWorker | string,
    options: { force?: boolean; fetchImpl?: typeof fetch; timeoutMs?: number; url?: string } = {},
  ): Promise<EgressWorker> {
    const worker = this.getWorker(workerOrId)
    if (!worker) throw new Error("unknown egress worker")
    const now = this.now()
    if (
      !options.force &&
      worker.exitCheckedAt &&
      now - worker.exitCheckedAt < this.exitCacheMs &&
      !worker.exitError
    ) {
      return worker
    }
    const fetchImpl = options.fetchImpl ?? globalThis.fetch
    const url = options.url ?? this.exitProbeUrl
    const timeoutMs = positiveNumber(options.timeoutMs, this.exitProbeTimeoutMs)
    const ctrl = new AbortController()
    const timer = setTimeout(() => ctrl.abort(new Error(`exit probe timed out after ${timeoutMs}ms`)), timeoutMs)
    if (typeof (timer as { unref?: () => void }).unref === "function") (timer as { unref: () => void }).unref()
    try {
      const res = await fetchImpl(url, {
        method: "GET",
        headers: { accept: "text/plain" },
        proxy: worker.proxyUrl,
        signal: ctrl.signal,
      } as RequestInit & { proxy?: string })
      if (!res || !res.ok) throw new Error(`trace probe returned ${res?.status ?? "no response"}`)
      const text = await res.text()
      const get = (key: string) => {
        const m = text.match(new RegExp(`^${key}=(.+)$`, "m"))
        return m ? m[1].trim() : ""
      }
      let ip = get("ip")
      let extra: { ip?: string; ipv4?: string; ipv6?: string; loc?: string; colo?: string; warp?: string } = {}
      if (!ip) {
        try {
          extra = JSON.parse(text)
          ip = String(extra.ip ?? extra.ipv4 ?? extra.ipv6 ?? "")
        } catch {
          // Fall back to spotting a literal address in HTML/text responses.
          const m = text.match(/\b(?:\d{1,3}\.){3}\d{1,3}\b|\b(?:[0-9a-fA-F]{1,4}:){2,}[0-9a-fA-F:]*\b/)
          if (m) ip = m[0]
        }
      }
      if (ip) {
        const clean = ip.replace(/^\[|\]$/g, "")
        if (clean.includes(":")) {
          worker.exitIpv6 = clean
        } else {
          worker.exitIpv4 = clean
        }
      }
      if (extra.ipv4 && !worker.exitIpv4) {
        worker.exitIpv4 = extra.ipv4
      }
      if (extra.ipv6 && !worker.exitIpv6) {
        worker.exitIpv6 = extra.ipv6
      }
      worker.exitLocation = get("loc") || extra.loc || worker.exitLocation
      worker.exitColo = get("colo") || extra.colo || worker.exitColo
      worker.exitWarp = get("warp") || extra.warp || worker.exitWarp
      worker.exitCheckedAt = this.now()
      worker.exitError = undefined
      return worker
    } catch (err) {
      worker.exitCheckedAt = this.now()
      worker.exitError = (err as Error)?.message ?? String(err)
      throw err
    } finally {
      clearTimeout(timer)
    }
  }

  async probeAllExits(
    options: { force?: boolean; fetchImpl?: typeof fetch; timeoutMs?: number; url?: string } = {},
  ): Promise<EgressWorkerStatus[]> {
    await Promise.all(
      this.workers.map((worker) =>
        this.probeExit(worker, options).catch(() => {
          // probeExit recorded exitError on the worker; one dead tunnel must not
          // hide the status of the rest of the pool.
          return null
        }),
      ),
    )
    return this.getStatus()
  }
}

export function createEgressPool(options?: EgressPoolOptions | string[]): EgressPool {
  return new EgressPool(options ?? {})
}

export default EgressPool

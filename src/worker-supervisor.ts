// Start the `wireproxy` workers described by the generated warp-pool TOMLs.
//
// open-proxy only needs the worker *endpoints* to exist; rotation replaces a
// worker in place (`scripts/rotate-worker.ts`). This module covers the cold
// start: for every configured worker that has a config file but is not already
// listening, spawn one detached `wireproxy -c <config>` and record its pidfile.
// Workers that are already listening are left alone.
import fs from "node:fs"
import net from "node:net"
import path from "node:path"
import { spawn } from "node:child_process"

const isWindows = process.platform === "win32"

export interface SupervisorEntry {
  /** Worker endpoint; pool entries use `url`, callers may pass `proxyUrl`. */
  url?: string
  proxyUrl?: string
  configPath?: string
}

export interface SuperviseOptions {
  /** wireproxy binary; defaults to WIREPROXY_BIN or a PATH lookup. */
  binary?: string
  /** How long a TCP connect may take before a worker counts as down. */
  probeTimeoutMs?: number
  log?: (message: string) => void
}

function whichSync(bin: string): string | null {
  if (bin.includes(path.sep) || bin.includes("/") || bin.includes("\\")) return fs.existsSync(bin) ? bin : null
  const exts = isWindows ? [".exe", ".cmd", ".bat", ""] : [""]
  for (const dir of (process.env.PATH || "").split(path.delimiter)) {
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

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === "EPERM"
  }
}

function hostPortOf(proxyUrl: string): { host: string; port: number } | null {
  try {
    const u = new URL(proxyUrl)
    const port = Number(u.port)
    let host = u.hostname.replace(/^\[|\]$/g, "")
    // A wildcard bind is reachable over loopback from this machine.
    if (host === "0.0.0.0" || host === "::" || host === "") host = "127.0.0.1"
    if (!Number.isInteger(port) || port <= 0 || !host) return null
    return { host, port }
  } catch {
    return null
  }
}

/** True when something is accepting TCP connections at the worker endpoint. */
export function isListening(proxyUrl: string, timeoutMs = 400): Promise<boolean> {
  const hp = hostPortOf(proxyUrl)
  if (!hp) return Promise.resolve(false)
  return new Promise((resolve) => {
    const socket = net.createConnection({ host: hp.host, port: hp.port })
    let settled = false
    const finish = (ok: boolean) => {
      if (settled) return
      settled = true
      socket.removeAllListeners()
      socket.destroy()
      resolve(ok)
    }
    socket.setTimeout(timeoutMs, () => finish(false))
    socket.once("connect", () => finish(true))
    socket.once("error", () => finish(false))
  })
}

function pidFileOf(configPath: string): string {
  return `${configPath}.pid`
}

function pidFromFile(configPath: string): number | null {
  try {
    const pid = Number(fs.readFileSync(pidFileOf(configPath), "utf8").trim())
    return Number.isInteger(pid) && pid > 0 && pidAlive(pid) ? pid : null
  } catch {
    return null
  }
}

/**
 * Ensure every worker with a config file has a live `wireproxy` listener.
 * Returns the worker URLs that were started. Safe to call repeatedly: anything
 * already listening is left untouched.
 */
export async function ensureWireproxyWorkers(
  entries: SupervisorEntry[],
  options: SuperviseOptions = {},
): Promise<string[]> {
  const log = options.log ?? (() => {})
  const starts: Array<{ url: string; configPath: string }> = []
  for (const entry of entries) {
    if (!entry.configPath) continue
    const url = entry.url || entry.proxyUrl || ""
    if (!url) continue
    const configPath = path.resolve(entry.configPath)
    if (!fs.existsSync(configPath)) continue
    if (await isListening(url)) continue
    // A stale pidfile must not stop the worker from being started.
    starts.push({ url, configPath })
  }
  if (!starts.length) return []

  const bin = options.binary || process.env.WIREPROXY_BIN || whichSync("wireproxy")
  if (!bin) {
    log(`egress: ${starts.length} wireproxy worker(s) not listening and wireproxy is not on PATH (set WIREPROXY_BIN); using direct worker endpoints`)
    return []
  }

  const started: string[] = []
  for (const { url, configPath } of starts) {
    // Re-check after awaiting: another process (or a prior iteration) may have
    // brought this listener up in the meantime.
    if (await isListening(url, 200)) continue
    // Clear a stale pidfile so rotation does not target a recycled PID.
    const stalePid = pidFromFile(configPath)
    if (stalePid && stalePid !== process.pid) {
      // Only remove the file; never kill an unrelated process.
      try { fs.rmSync(pidFileOf(configPath), { force: true }) } catch {}
    }
    try {
      const child = spawn(bin, ["-c", configPath], {
        stdio: "ignore",
        detached: true,
        env: { ...process.env },
        windowsHide: true,
      })
      child.once("error", (err) => log(`egress: failed to start wireproxy for ${url}: ${err.message}`))
      child.unref()
      if (child.pid) {
        try { fs.writeFileSync(pidFileOf(configPath), String(child.pid)) } catch {}
        started.push(url)
        log(`egress: started wireproxy for ${url} (pid ${child.pid})`)
      }
    } catch (err) {
      log(`egress: failed to start wireproxy for ${url}: ${(err as Error)?.message ?? err}`)
    }
  }
  // Give the spawned listeners a moment to bind so the first request does not
  // race startup. A slow handshake is fine: the pool retries other workers.
  const deadline = Date.now() + 5_000
  for (const url of started) {
    for (;;) {
      if (await isListening(url, 150)) break
      if (Date.now() >= deadline) break
      await new Promise((r) => setTimeout(r, 100))
    }
  }
  return started
}

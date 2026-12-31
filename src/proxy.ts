// Resilient upstream fetch + SSE passthrough.
//
// Requests go through a local wireproxy endpoint using Bun's native `proxy`
// fetch option. The proxy only forwards raw TLS bytes (SOCKS5 / HTTP CONNECT),
// so Bun's native TLS ClientHello reaches opencode.ai unchanged.
//
// Retryable upstream statuses (403/429) and pre-header tunnel/network errors are
// inspected *before* any response headers reach the client, the error body is
// discarded, the offending worker is put on cooldown, and the request is
// retried on a different worker.

import type { EgressPool, EgressWorker } from "./egress-pool.ts"

export const MAX_RETRIES = 3
export const DEFAULT_MAX_RETRIES = MAX_RETRIES
export const RETRYABLE_UPSTREAM_STATUSES = Object.freeze([403, 429] as const)
const RETRYABLE_STATUS_SET = new Set<number>(RETRYABLE_UPSTREAM_STATUSES)

export function isRetryableUpstreamStatus(status: number): boolean {
  return RETRYABLE_STATUS_SET.has(Number(status))
}

export interface UpstreamFetchOptions {
  pool?: EgressPool | null
  /** Total attempts including the first one. Defaults to MAX_RETRIES (3). */
  maxRetries?: number
  attempts?: number
  retryStatuses?: Iterable<number>
  /** Abort a single attempt if response headers don't arrive in time. */
  headersTimeoutMs?: number
  timeoutMs?: number
  fetchImpl?: typeof fetch
  /** Model being requested; a 429 is scoped to this (exit IP, model) bucket. */
  model?: string
  /** Optional hooks, mostly useful for tests/diagnostics. */
  onAttempt?: (info: {
    attempt: number
    maxAttempts: number
    worker: EgressWorker | null
    status?: number
    error?: unknown
  }) => void
}

export interface UpstreamFetchInit extends RequestInit {
  pool?: EgressPool | null
  maxRetries?: number
  headersTimeoutMs?: number
  timeoutMs?: number
  fetchImpl?: typeof fetch
  /** Model being requested; a 429 is scoped to this (exit IP, model) bucket. */
  model?: string
}

let defaultPool: EgressPool | null = null

export function setDefaultEgressPool(pool: EgressPool | null): void {
  defaultPool = pool
}

export function getDefaultEgressPool(): EgressPool | null {
  return defaultPool
}

function abortReason(signal: AbortSignal, fallback?: unknown): unknown {
  if (signal.reason !== undefined) return signal.reason
  if (fallback !== undefined) return fallback
  const err = new Error("The operation was aborted.")
  err.name = "AbortError"
  return err
}

function errName(err: unknown): string {
  return String((err as { name?: string } | null)?.name ?? "")
}

function errMessage(err: unknown): string {
  return String((err as { message?: string } | null)?.message ?? err ?? "network error")
}

function isTimeoutReason(err: unknown): boolean {
  if (!err) return false
  const name = errName(err)
  const message = errMessage(err)
  if (/TimeoutError/i.test(name)) return true
  if (/headers wall|never responded within|pre-?header.*time(d)? ?out|tunnel.*time(d)? ?out/i.test(message)) return true
  // AbortError / "client went away" must never masquerade as a timeout.
  if (/AbortError|client went away/i.test(name) || /AbortError|client went away/i.test(message)) return false
  return /\btimed?\s*out\b/i.test(message)
}

function asNumber(value: unknown, fallback: number): number {
  const n = Number(value)
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback
}

async function discardResponseBody(res: Response): Promise<void> {
  if (!res || !res.body) return
  try {
    const reader = res.body.getReader()
    for (;;) {
      const { done } = await reader.read()
      if (done) break
    }
  } catch {
    try {
      await res.body.cancel()
    } catch {}
  }
}

async function readResponseBodyBuffer(res: Response): Promise<ArrayBuffer | null> {
  if (!res || !res.body) return null
  try {
    return await res.arrayBuffer()
  } catch {
    return null
  }
}

/** Upstream's `retry-after` for a 429, in milliseconds (0 when absent). */
function retryAfterMsOf(res: Response): number {
  const raw = res.headers.get("retry-after")
  if (!raw) return 0
  const n = Number(raw)
  if (Number.isFinite(n)) return Math.max(0, n * 1000)
  const at = Date.parse(raw)
  return Number.isFinite(at) ? Math.max(0, at - Date.now()) : 0
}

function responseFromBuffer(res: Response, body: ArrayBuffer | null): Response {
  const out = new Response(body, {
    status: res.status,
    statusText: res.statusText,
    headers: res.headers,
  })
  try {
    Object.defineProperty(out, "url", { value: res.url, configurable: true })
    Object.defineProperty(out, "redirected", { value: res.redirected, configurable: true })
  } catch {}
  return out
}

interface TrackedBody {
  response: Response
  done: () => void
}

/**
 * Wrap a response body so its worker's `activeStreams` is incremented while a
 * reader is attached and decremented exactly once when the stream ends, errors,
 * or is cancelled by the client. The stream passes chunks straight through with
 * highWaterMark 0 — no buffering delay for SSE.
 */
export function trackStreamResponse(
  res: Response,
  worker: EgressWorker,
  pool: EgressPool,
  onSettled?: () => void,
): TrackedBody {
  let settled = false
  let reader: ReadableStreamDefaultReader<Uint8Array> | null = null
  const done = () => {
    if (settled) return
    settled = true
    pool.endStream(worker)
    onSettled?.()
  }
  if (!res.body) {
    // No body to read: nothing is streaming on this worker.
    return { response: res, done }
  }
  // Count the stream from the moment headers are ready to be handed out, not
  // only after the first chunk: least-connections selection must see it.
  pool.beginStream(worker)
  reader = res.body.getReader()
  const body = new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        try {
          const { done: finished, value } = await reader!.read()
          if (finished) {
            controller.close()
            done()
            return
          }
          if (value !== undefined) controller.enqueue(value)
        } catch (err) {
          controller.error(err)
          done()
        }
      },
      async cancel(reason) {
        try {
          await reader!.cancel(reason)
        } catch {}
        done()
      },
    },
    { highWaterMark: 0 },
  )
  // If the consumer never touches the body, canceling/aborting still releases
  // the worker when the runtime tears the response down.
  let out: Response
  try {
    out = new Response(body, {
      status: res.status,
      statusText: res.statusText,
      headers: res.headers,
    })
    Object.defineProperty(out, "url", { value: res.url, configurable: true })
    Object.defineProperty(out, "redirected", { value: res.redirected, configurable: true })
  } catch {
    try {
      reader.cancel().catch(() => {})
    } catch {}
    done()
    return { response: res, done }
  }
  return { response: out, done }
}

function defaultProxyEnv(): boolean {
  // Only used to keep the module independent of Node types.
  return typeof process !== "undefined"
}

export async function upstreamFetch(
  url: string | URL,
  init: UpstreamFetchInit = {},
  optionsInput: UpstreamFetchOptions | EgressPool = {},
): Promise<Response> {
  const options: UpstreamFetchOptions =
    optionsInput && typeof (optionsInput as EgressPool).acquireWorker === "function"
      ? { pool: optionsInput as EgressPool }
      : (optionsInput as UpstreamFetchOptions)
  const pool = options.pool !== undefined ? options.pool : (init.pool ?? defaultPool)
  const fetchImpl = options.fetchImpl ?? init.fetchImpl ?? globalThis.fetch
  const maxAttempts = options.maxRetries !== undefined
    ? Math.max(1, asNumber(options.maxRetries, MAX_RETRIES))
    : init.maxRetries !== undefined
      ? Math.max(1, asNumber(init.maxRetries, MAX_RETRIES))
      : MAX_RETRIES
  const retryStatuses = new Set<number>(
    options.retryStatuses ? Array.from(options.retryStatuses, Number) : RETRYABLE_UPSTREAM_STATUSES,
  )
  const originalSignal = init.signal ?? undefined
  const headersTimeoutMs = asNumber(
    options.headersTimeoutMs ?? init.headersTimeoutMs ?? options.timeoutMs ?? init.timeoutMs,
    0,
  )

  // Strip non-fetch knobs before handing the init to fetch().
  const {
    pool: _pool,
    maxRetries: _maxRetries,
    headersTimeoutMs: _headersTimeoutMs,
    timeoutMs: _timeoutMs,
    fetchImpl: _fetchImpl,
    model: _model,
    ...baseInit
  } = init
  void _pool
  void _maxRetries
  void _headersTimeoutMs
  void _timeoutMs
  void _fetchImpl
  void _model

  // Without a configured pool this is a plain fetch: existing BYOK / local
  // mock setups must behave exactly as they did before WARP was added.
  if (!pool || !Array.isArray(pool.workers) || pool.workers.length === 0) {
    return fetchImpl(url, baseInit)
  }

  const model = options.model ?? init.model
  const tried = new Set<string>()
  let lastError: unknown = null
  let lastRetryableResponse: Response | null = null
  // A pre-header timeout (headers wall / TimeoutError) is a worker failure and
  // may be retried on another worker with a fresh timer. A genuine client abort
  // stays sticky and is never treated as a failure.
  let ignoreOriginalSignal = false

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    if (!ignoreOriginalSignal && originalSignal?.aborted) {
      throw abortReason(originalSignal)
    }

    const worker = pool.acquireWorker(tried, model)
    if (!worker) {
      throw lastError ?? new Error("no egress workers configured")
    }
    worker.totalRequests += 1

    const attemptCtl = new AbortController()
    let timedOut = false
    let timeoutTimer: ReturnType<typeof setTimeout> | null = null
    if (headersTimeoutMs > 0) {
      timeoutTimer = setTimeout(() => {
        timedOut = true
        attemptCtl.abort(new Error(`upstream never responded within ${headersTimeoutMs}ms (headers wall)`))
      }, headersTimeoutMs)
      if (typeof (timeoutTimer as { unref?: () => void }).unref === "function") {
        ;(timeoutTimer as { unref: () => void }).unref()
      }
    }
    let abortFromClient = false
    const onOriginalAbort = () => {
      abortFromClient = true
      attemptCtl.abort(abortReason(originalSignal!, new Error("client went away")))
    }
    if (originalSignal && !ignoreOriginalSignal) {
      if (originalSignal.aborted) {
        if (timeoutTimer) clearTimeout(timeoutTimer)
        throw abortReason(originalSignal)
      }
      originalSignal.addEventListener("abort", onOriginalAbort, { once: true })
    }
    const cleanupAttempt = () => {
      if (timeoutTimer) {
        clearTimeout(timeoutTimer)
        timeoutTimer = null
      }
      if (originalSignal && !ignoreOriginalSignal) originalSignal.removeEventListener("abort", onOriginalAbort)
    }

    let res: Response
    try {
      options.onAttempt?.({ attempt, maxAttempts, worker })
      res = await fetchImpl(url, {
        ...baseInit,
        signal: attemptCtl.signal,
        proxy: worker.proxyUrl,
      } as RequestInit & { proxy?: string })
      // Headers arrived: the timeout only protects the pre-header phase. The
      // original signal stays linked while the body streams.
      if (timeoutTimer) {
        clearTimeout(timeoutTimer)
        timeoutTimer = null
      }
    } catch (err) {
      cleanupAttempt()
      options.onAttempt?.({ attempt, maxAttempts, worker, error: err })
      const timeoutAbort =
        timedOut ||
        (originalSignal?.aborted === true && isTimeoutReason(originalSignal.reason)) ||
        (!abortFromClient && isTimeoutReason(err))
      // A caller abort (Ctrl-C, client disconnect) is not a worker failure.
      if (!timeoutAbort && (originalSignal?.aborted || abortFromClient)) {
        throw abortReason(originalSignal, err)
      }
      // Network / tunnel / headers-timeout failure before headers: fail this
      // worker and retry on another one.
      lastError = err
      pool.reportFailure(worker, 0)
      tried.add(worker.id)
      tried.add(worker.proxyUrl)
      if (timeoutAbort) {
        // The outer wall signal is one-shot; subsequent attempts use a fresh
        // timer instead of an already-aborted signal.
        ignoreOriginalSignal = true
      }
      if (attempt < maxAttempts) continue
      throw lastError
    }

    const status = res.status
    if (retryStatuses.has(status)) {
      options.onAttempt?.({ attempt, maxAttempts, worker, status })
      // The final attempt still reports the worker so rotation/cooldowns match
      // what the upstream actually said, but its body is preserved for the
      // client (the caller's existing error/fallback handling expects JSON).
      if (attempt >= maxAttempts) {
        const body = await readResponseBodyBuffer(res)
        cleanupAttempt()
        pool.reportFailure(worker, status, { model, retryAfterMs: retryAfterMsOf(res) })
        lastRetryableResponse = responseFromBuffer(res, body)
        await pool.waitForCapture?.()
        return lastRetryableResponse
      }
      // Errors must never leak to the client: consume/discard the body before
      // trying the next worker. No response headers have been written yet.
      await discardResponseBody(res)
      cleanupAttempt()
      pool.reportFailure(worker, status, { model, retryAfterMs: retryAfterMsOf(res) })
      tried.add(worker.id)
      tried.add(worker.proxyUrl)
      // A 403 pair may kick off a background CLI signature capture. Await it
      // before the retry so refreshed headers/preamble/tools are used.
      await pool.waitForCapture?.()
      continue
    }

    // Valid, non-retryable response: release the retry loop's signal/timer
    // plumbing, mark the worker healthy, and stream the body through with
    // active-stream accounting.
    pool.reportSuccess(worker, model)
    if (!res.body) {
      cleanupAttempt()
      return res
    }
    const tracked = trackStreamResponse(res, worker, pool, cleanupAttempt)
    return tracked.response
  }

  if (lastRetryableResponse) return lastRetryableResponse
  throw lastError ?? new Error("upstream request failed")
}

export const fetchWithFailover = upstreamFetch
export const fetchUpstream = upstreamFetch
export const fetchWithRetry = upstreamFetch
export const proxyFetch = upstreamFetch
export const proxyUpstreamFetch = upstreamFetch

// Keep this helper referenced for runtimes without `process` typing.
void defaultProxyEnv

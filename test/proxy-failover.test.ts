import { describe, test, expect } from "bun:test"
import { EgressPool } from "../src/egress-pool.ts"
import { upstreamFetch, MAX_RETRIES } from "../src/proxy.ts"

function sseResponse(chunks: string[]) {
  const encoder = new TextEncoder()
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk))
      controller.close()
    },
  })
  return new Response(body, {
    status: 200,
    headers: { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache" },
  })
}

function errorResponse(status: number, detail: string) {
  return new Response(JSON.stringify({ type: "error", error: { type: status === 429 ? "FreeUsageLimitError" : "FreeTierError", message: detail } }), {
    status,
    headers: { "content-type": "application/json" },
  })
}

describe("pre-stream retry failover", () => {
  test("429 -> 429 -> 200 SSE: client sees only the uninterrupted 200 text/event-stream", async () => {
    const pool = new EgressPool({
      proxies: [
        "socks5://127.0.0.1:40001",
        "socks5://127.0.0.1:40002",
        "socks5://127.0.0.1:40003",
      ],
      cooldown429Ms: 90_000,
    })
    const seenProxies: string[] = []
    const seenStatuses: number[] = []
    const fetchMock = (async (_url: string | URL | Request, init?: RequestInit & { proxy?: string }) => {
      seenProxies.push(init?.proxy ?? "")
      const attempt = seenProxies.length
      if (attempt === 1) {
        seenStatuses.push(429)
        return errorResponse(429, "FreeUsageLimitError: worker one exhausted")
      }
      if (attempt === 2) {
        seenStatuses.push(429)
        return errorResponse(429, "FreeUsageLimitError: worker two exhausted")
      }
      seenStatuses.push(200)
      return sseResponse([
        'data: {"id":"1","object":"chat.completion.chunk","model":"m","choices":[{"index":0,"delta":{"content":"hello "},"finish_reason":null}]}\n\n',
        'data: {"id":"1","object":"chat.completion.chunk","model":"m","choices":[{"index":0,"delta":{"content":"world"},"finish_reason":"stop"}]}\n\n',
        "data: [DONE]\n\n",
      ])
    }) as unknown as typeof fetch

    const res = await upstreamFetch("https://opencode.ai/inference/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    }, {
      pool,
      maxRetries: MAX_RETRIES,
      fetchImpl: fetchMock,
    })

    expect(res.status).toBe(200)
    expect(res.headers.get("content-type")).toContain("text/event-stream")
    expect(seenProxies).toEqual([
      "socks5://127.0.0.1:40001",
      "socks5://127.0.0.1:40002",
      "socks5://127.0.0.1:40003",
    ])
    expect(seenStatuses).toEqual([429, 429, 200])

    // The failed workers are cooling down; the successful one is healthy.
    expect(pool.workers[0].cooldownUntil).toBeGreaterThan(Date.now())
    expect(pool.workers[1].cooldownUntil).toBeGreaterThan(Date.now())
    expect(pool.workers[2].cooldownUntil).toBe(0)
    expect(pool.workers[0].consecutiveFailures).toBe(1)
    expect(pool.workers[1].consecutiveFailures).toBe(1)

    // activeStreams is counted while the SSE stream is open.
    expect(pool.workers[2].activeStreams).toBe(1)
    const text = await res.text()
    expect(text).toContain('"content":"hello "')
    expect(text).toContain('"content":"world"')
    expect(text).toContain("data: [DONE]")
    expect(text).not.toContain("FreeUsageLimitError")
    expect(text).not.toContain("error")
    // ...and released when the stream closes.
    expect(pool.workers[2].activeStreams).toBe(0)
  })

  test("403 -> 403 triggers signature capture before the third worker's 200", async () => {
    const events: string[] = []
    const pool = new EgressPool({
      proxies: ["socks5://127.0.0.1:40001", "socks5://127.0.0.1:40002", "socks5://127.0.0.1:40003"],
      captureSignature: async () => {
        events.push("capture")
        await new Promise((r) => setTimeout(r, 5))
        events.push("captured")
      },
    })
    const fetchMock = (async (_url: string | URL | Request, init?: RequestInit & { proxy?: string }) => {
      events.push(`fetch:${init?.proxy}`)
      if (events.filter((e) => e.startsWith("fetch:")).length < 3) return errorResponse(403, "FreeTierError")
      return sseResponse(["data: [DONE]\n\n"])
    }) as unknown as typeof fetch
    const res = await upstreamFetch("https://opencode.ai/inference/v1/chat/completions", { method: "POST", body: "{}" }, { pool, fetchImpl: fetchMock })
    expect(res.status).toBe(200)
    await res.text()
    expect(events.filter((e) => e === "capture").length).toBe(1)
    // Capture finished before the third attempt was sent.
    expect(events.indexOf("captured")).toBeLessThan(events.lastIndexOf("fetch:socks5://127.0.0.1:40003"))
  })

  test("network/tunnel failure before headers retries on another worker", async () => {
    const pool = new EgressPool({
      proxies: ["socks5://127.0.0.1:40001", "socks5://127.0.0.1:40002"],
    })
    let calls = 0
    const fetchMock = (async (_url: string | URL | Request, init?: RequestInit & { proxy?: string }) => {
      calls++
      if (calls === 1) throw new TypeError("SOCKS5 tunnel connect failed")
      expect(init?.proxy).toBe("socks5://127.0.0.1:40002")
      return sseResponse(["data: ok\n\n"])
    }) as unknown as typeof fetch
    const res = await upstreamFetch("https://opencode.ai/inference/v1/chat/completions", { method: "POST" }, { pool, fetchImpl: fetchMock })
    expect(res.status).toBe(200)
    await res.text()
    expect(calls).toBe(2)
    expect(pool.workers[0].cooldownUntil).toBeGreaterThan(Date.now())
    expect(pool.workers[0].activeStreams).toBe(0)
  })

  test("pre-header tunnel timeout retries on another worker", async () => {
    const pool = new EgressPool({
      proxies: ["socks5://127.0.0.1:40001", "socks5://127.0.0.1:40002"],
    })
    const proxies: string[] = []
    const fetchMock = ((_url: string | URL | Request, init?: RequestInit & { proxy?: string; signal?: AbortSignal }) => {
      proxies.push(init?.proxy ?? "")
      if (proxies.length === 1) {
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(init.signal?.reason ?? new Error("aborted")), { once: true })
        })
      }
      return Promise.resolve(sseResponse(["data: [DONE]\n\n"]))
    }) as unknown as typeof fetch
    const res = await upstreamFetch(
      "https://opencode.ai/inference/v1/chat/completions",
      { method: "POST" },
      { pool, fetchImpl: fetchMock, headersTimeoutMs: 20 },
    )
    expect(res.status).toBe(200)
    await res.text()
    expect(proxies).toEqual(["socks5://127.0.0.1:40001", "socks5://127.0.0.1:40002"])
    expect(pool.workers[0].cooldownUntil).toBeGreaterThan(Date.now())
    expect(pool.workers[0].consecutiveFailures).toBe(1)
    expect(pool.workers[0].activeStreams).toBe(0)
  })

  test("all attempts 429 returns the final 429 cleanly to the caller", async () => {
    const pool = new EgressPool({
      proxies: ["socks5://127.0.0.1:40001", "socks5://127.0.0.1:40002", "socks5://127.0.0.1:40003"],
    })
    let calls = 0
    const fetchMock = (async () => {
      calls++
      return errorResponse(429, `rate limited #${calls}`)
    }) as unknown as typeof fetch
    const res = await upstreamFetch("https://opencode.ai/inference/v1/chat/completions", { method: "POST" }, { pool, maxRetries: 3, fetchImpl: fetchMock })
    expect(calls).toBe(3)
    expect(res.status).toBe(429)
    const body = await res.json()
    expect(body.error.type).toBe("FreeUsageLimitError")
    expect(body.error.message).toBe("rate limited #3")
    expect(pool.workers.every((w) => w.activeStreams === 0)).toBe(true)
  })

  test("client AbortSignal cancels upstream immediately without marking the worker failed", async () => {
    const pool = new EgressPool({
      proxies: ["socks5://127.0.0.1:40001", "socks5://127.0.0.1:40002"],
    })
    const ctrl = new AbortController()
    let started = false
    let abortReason: unknown
    const fetchMock = ((_url: string | URL | Request, init?: RequestInit) => {
      started = true
      return new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          abortReason = init.signal?.reason
          reject(init.signal?.reason ?? new Error("aborted"))
        }, { once: true })
      })
    }) as unknown as typeof fetch
    const pending = upstreamFetch("https://opencode.ai/inference/v1/chat/completions", {
      method: "POST",
      signal: ctrl.signal,
    }, { pool, fetchImpl: fetchMock })
    // Let the mock fetch start.
    await new Promise((r) => setTimeout(r, 5))
    expect(started).toBe(true)
    ctrl.abort(new DOMException("client went away", "AbortError"))
    await expect(pending).rejects.toThrow(/client went away|aborted|AbortError/i)
    expect(abortReason).toBeDefined()
    const w = pool.workers[0]
    expect(w.consecutiveFailures).toBe(0)
    expect(w.totalFailures).toBe(0)
    expect(w.cooldownUntil).toBe(0)
    expect(w.activeStreams).toBe(0)
  })

  test("cancelling the SSE consumer releases activeStreams", async () => {
    const pool = new EgressPool({
      proxies: ["socks5://127.0.0.1:40001"],
    })
    const encoder = new TextEncoder()
    const fetchMock = (async () => {
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode("data: first\n\n"))
        },
      })
      return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } })
    }) as unknown as typeof fetch
    const res = await upstreamFetch("https://opencode.ai/inference/v1/chat/completions", { method: "POST" }, { pool, fetchImpl: fetchMock, maxRetries: 1 })
    expect(pool.workers[0].activeStreams).toBe(1)
    const reader = res.body!.getReader()
    const first = await reader.read()
    expect(new TextDecoder().decode(first.value)).toContain("first")
    await reader.cancel("client gone")
    expect(pool.workers[0].activeStreams).toBe(0)
  })
})

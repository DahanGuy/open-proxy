<p align="center">
  <img src="assets/logo.png" width="96" alt="open-proxy" />
</p>

<p align="center"><b>open-proxy</b></p>
<p align="center">Use OpenCode Zen's free models from any AI coding agent, through isolated WARP egress tunnels.</p>
<p align="center"><sub>No account. No API key. OpenAI&nbsp;and&nbsp;Anthropic&nbsp;compatible. Bun-native TLS fingerprints. Runs on your machine.</sub></p>

<p align="center">
  <a href="https://discord.gg/fYcQvxcCW">
    <img src="https://img.shields.io/badge/Discord-Join%20the%20server-5865F2?style=flat-square&labelColor=1a1612&logo=discord&logoColor=white" alt="Join the Discord server">
  </a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue?style=flat-square&labelColor=1a1612" alt="MIT License"></a>
  <img src="https://img.shields.io/badge/bun-1.2%2B-8b8b8b?style=flat-square&labelColor=1a1612" alt="Bun 1.2+">
  <img src="https://img.shields.io/badge/node-18%2B%20(BYOK)-8b8b8b?style=flat-square&labelColor=1a1612" alt="Node 18+">
  <img src="https://img.shields.io/badge/dependencies-0-8b8b8b?style=flat-square&labelColor=1a1612" alt="Zero dependencies">
  <img src="https://img.shields.io/badge/egress-isolated%20WARP-8b8b8b?style=flat-square&labelColor=1a1612" alt="Isolated WARP egress">
</p>

---

**open-proxy** is a fork of [zen-proxy](https://github.com/12errh/zen-proxy) by 12errh, extended with isolated per-worker WARP egress rotation and pre-stream retry failover. It keeps the MIT license and the original goal: let any coding agent (Claude Code, Codex, Cline, plain OpenAI/Anthropic SDKs) talk to OpenCode Zen's anonymous free models through one local endpoint.

The main addition is an **isolated WARP egress pool**. Instead of sharing one global VPN interface, open-proxy runs `N` independent userspace `wireproxy` tunnels (SOCKS5 or HTTP `CONNECT`). Upstream `fetch()` calls go through a chosen tunnel; Bun's native TLS `ClientHello` reaches `opencode.ai` untouched because the proxy never performs TLS termination or MITM. If a worker hits `403 FreeTierError` or `429 FreeUsageLimitError`, open-proxy silently retries through another worker **before** writing response headers to the client, so active SSE streams are never dropped and clients never see transient upstream limits.

## Why this design

- **Native TLS fingerprint preserved**: requests use Bun's `fetch(..., { proxy })` over raw `wireproxy` SOCKS5/HTTP tunnels. No TLS-terminating local MITM proxy.
- **No global `warp-cli` restarts**: each worker is its own WireGuard profile + `wireproxy` listener. Rotating or cooling down one worker never disconnects SSE streams on another worker.
- **Least-connections selection**: new requests prefer the healthy worker with the fewest active SSE streams.
- **Per-worker cooldowns**:
  - `429` (`FreeUsageLimitError`) → worker cooldown (default `90_000` ms) and optional async rotation of that worker once it is idle (`activeStreams === 0`).
  - `403` (`FreeTierError`) → short cooldown (default `30_000` ms). Two distinct workers returning `403` consecutively trigger `captureSignature()` (refreshes User-Agent headers, system preamble, and tool schemas via OpenCode's CLI capture routine) before the next retry.
- **Pre-stream failover**: statuses `403`/`429` and network/tunnel/headers timeouts are handled before any response headers are sent. Error bodies are consumed/discarded, the worker is cooled down, and another worker is tried, up to `MAX_RETRIES` attempts (default `3`). Only if every attempt fails does the client receive the final upstream error.
- **Zero-buffering SSE passthrough**: once a valid response arrives, `activeStreams` is incremented, the response body is streamed straight through, and `activeStreams` is decremented in a `finally`/cancel path when the stream ends or the client disconnects.
- **Client abort propagation**: canceling the client request aborts the active upstream fetch immediately without marking the worker as failed.

## Requirements

- [Bun](https://bun.sh) 1.2+ for the WARP egress path (`bun run`, `bun test`).
- Node.js 18+ still works for direct/BYOK mode without WARP workers.
- Optional for the WARP pool: [`wireproxy`](https://github.com/octeep/wireproxy) on `PATH`, and `wgcf` if you prefer it over Cloudflare's WARP registration API.
- Generated worker listeners use **HTTP CONNECT** because Bun's `fetch(..., { proxy })` accepts HTTP/HTTPS proxies but rejects `socks5://` URLs. `IPV6_SUBNET` adds a secondary SOCKS5 listener bound to each derived IPv6 address.

## Quick start

```bash
git clone https://github.com/DahanGuy/open-proxy.git open-proxy
cd open-proxy
cp .env.example .env
bun run start
```

One-line installers (Linux/macOS and Windows) are available at
`https://raw.githubusercontent.com/DahanGuy/open-proxy/main/install.sh` and
`install.ps1`.

The proxy listens on `http://127.0.0.1:8787` by default, and also keeps compatibility aliases for `zen-proxy.mjs`, `zen-proxy.json`, and the `zen-proxy` binary.

Point any agent at:

```text
baseURL = http://127.0.0.1:8787/v1
apiKey  = public
model   = big-pickle   (or any free model in the dashboard / models.json)
```

Anthropic-compatible clients use `http://127.0.0.1:8787` with the `/v1/messages` route.

## Setting up the isolated WARP pool

Generate `N` independent WARP WireGuard profiles and `wireproxy` TOML configs listening on sequential localhost ports `40001..4000N`:

```bash
bun scripts/setup-warp-pool.ts --count 5 --port-start 40001
```

The script uses `wgcf` when installed, otherwise registers each worker independently through Cloudflare's WARP registration API. It writes:

- `warp-pool/warp-worker-1.toml` … `warp-pool/warp-worker-N.toml`
- `warp-pool/warp-pool.json` (manifest with the generated proxy URLs)

Then export the pool and start `wireproxy` for each config:

```bash
export WARP_PROXIES=http://127.0.0.1:40001,http://127.0.0.1:40002,http://127.0.0.1:40003,http://127.0.0.1:40004,http://127.0.0.1:40005
# optional: spawn one wireproxy per generated config
bun scripts/setup-warp-pool.ts --count 5 --start
```

Every worker can be run in its own terminal or service manager:

```bash
wireproxy -c warp-pool/warp-worker-1.toml
```

### Optional IPv6 subnet bindings

On Linux you can give each worker a unique source IPv6 address derived from an IPv6 `/64`:

```bash
export IPV6_SUBNET=2001:db8:abcd:1::/64
bun scripts/setup-warp-pool.ts --count 5 --ipv6-subnet "$IPV6_SUBNET"
```

Each generated config gets a unique address (`...::1`, `...::2`, …) in an additional `BindAddress` listener. Assign the derived addresses to loopback first (the script prints the exact commands), for example:

```bash
sudo ip -6 addr add 2001:db8:abcd:1::1/128 dev lo
```

### Worker rotation on 429

If you want an idle worker that hit `429` to rotate its WARP identity automatically, set `WARP_ROTATE_CMD` to a script that rotates only that worker's WireGuard profile/wireproxy process. open-proxy passes `WIREPROXY_CONFIG`, `WARP_WORKER_ID`, and `WARP_PROXY_URL` in the environment and runs the command asynchronously only when `activeStreams === 0`. It never touches global `warp-cli` or other workers.

## Configuration

Environment variables (see `.env.example`):

| Variable | Default | Purpose |
| --- | --- | --- |
| `PORT` | `8787` | Local proxy listen port |
| `HOST` | `127.0.0.1` | Local proxy bind host |
| `WARP_PROXIES` | auto-discovered | Comma-separated `http://` `wireproxy` endpoints (Bun fetch requires HTTP CONNECT) |
| `WARP_POOL_DIR` | `./warp-pool` | Auto-discovery directory for generated `wireproxy` TOMLs |
| `IPV6_SUBNET` | unset | Optional IPv6 `/64` used by `setup-warp-pool.ts` |
| `MAX_RETRIES` | `3` | Total upstream attempts before returning the last error |
| `WARP_COOLDOWN_429_MS` | `90000` | Per-worker cooldown after `429` |
| `WARP_COOLDOWN_403_MS` | `30000` | Per-worker cooldown after `403` |
| `WARP_ROTATE_CMD` | unset | Optional per-worker async rotation command after `429` |
| `OPEN_PROXY_CONFIG` | `zen-proxy.json` | Config file path (legacy `ZEN_PROXY_CONFIG` still works) |
| `ZEN_URL` | `https://opencode.ai/inference/openai/v1` | Upstream base URL |

When neither `WARP_PROXIES` nor generated `wireproxy` configs are present, open-proxy falls back to a direct `fetch()` (useful for Node/BYOK setups and local tests).

## Diagnostics: `/health/egress`

`GET /health/egress` reports each worker's status, active SSE streams, cooldown remaining, and current exit IPv4/IPv6. Exit addresses are probed through each worker against Cloudflare's trace endpoint (`https://cloudflare.com/cdn-cgi/trace`) and cached; use `?refresh=1` to force a fresh probe.

```json
{
  "ok": true,
  "enabled": true,
  "pool": { "size": 3, "healthy": 2, "activeStreams": 1, "cooldown": 1 },
  "workers": [
    {
      "id": "http://127.0.0.1:40001",
      "proxyUrl": "http://127.0.0.1:40001",
      "status": "active",
      "available": true,
      "activeStreams": 1,
      "cooldownUntil": 0,
      "cooldownRemaining": 0,
      "consecutiveFailures": 0,
      "exitIpv4": "104.28.1.2",
      "exitIpv6": "2606:4700:110:8a1e::2"
    }
  ]
}
```

`GET /health` remains the lightweight liveness/upstream cache endpoint.

## Development and tests

```bash
bun run test:bun                 # full Bun test suite (mjs + ts)
bun test test/egress-pool.test.ts test/proxy-failover.test.ts test/setup-warp-pool.test.ts
bun run start                    # start with Bun
npm test                         # legacy Node test suite (Node 18+)
```

The failover test suite mocks `429 -> 429 -> 200 SSE` across workers and asserts the client sees only an uninterrupted `200 text/event-stream` response.

Key source files:

- `src/egress-pool.ts` — `EgressPool`, worker state, selection, cooldowns, rotation and `/health/egress` exit probes.
- `src/proxy.ts` — `upstreamFetch` pre-stream retry loop, SSE passthrough with stream accounting, abort handling.
- `scripts/setup-warp-pool.ts` — WARP profile + `wireproxy` config generator.
- `zen-proxy.mjs` — HTTP server, API translation, and integration of the egress pool.

## License

MIT. This project is a fork of [zen-proxy](https://github.com/12errh/zen-proxy), also MIT licensed. See [LICENSE](LICENSE).

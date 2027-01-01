<p align="center">
  <img src="assets/logo.png" width="96" alt="open-proxy" />
</p>

<p align="center"><b>open-proxy</b></p>
<p align="center">Use OpenCode Zen's free models from any AI coding agent, through isolated WARP egress tunnels.</p>
<p align="center"><sub>No account. No API key. OpenAI&nbsp;and&nbsp;Anthropic&nbsp;compatible. Bun-native TLS fingerprints. Runs on your machine.</sub></p>

---

**open-proxy** is a fork of [zen-proxy](https://github.com/12errh/zen-proxy) by 12errh, extended with isolated per-worker WARP egress rotation and pre-stream retry failover. It keeps the MIT license and the original goal: let any coding agent (Claude Code, Codex, Cline, plain OpenAI/Anthropic SDKs) talk to OpenCode Zen's anonymous free models through one local endpoint.

The main addition is an **isolated WARP egress pool**. Instead of sharing one global VPN interface, open-proxy runs `N` independent userspace `wireproxy` tunnels (SOCKS5 or HTTP `CONNECT`). Upstream `fetch()` calls go through a chosen tunnel; Bun's native TLS `ClientHello` reaches `opencode.ai` untouched because the proxy never performs TLS termination or MITM. If a worker hits `403 FreeTierError` or `429 FreeUsageLimitError`, open-proxy silently retries through another worker **before** writing response headers to the client, so active SSE streams are never dropped and clients never see transient upstream limits.

## Why this design

- **Native TLS fingerprint preserved**: requests use Bun's `fetch(..., { proxy })` over raw `wireproxy` SOCKS5/HTTP tunnels. No TLS-terminating local MITM proxy.
- **No global `warp-cli` restarts**: each worker is its own WireGuard profile + `wireproxy` listener. Rotating or cooling down one worker never disconnects SSE streams on another worker.
- **Least-connections selection**: new requests prefer the healthy worker with the fewest active SSE streams.
- **Per-worker, per-model cooldowns**:
  - `429` (`FreeUsageLimitError`) → the free-tier quota is scoped to one **(exit IP, model)** bucket. The worker is cooled **only for the requested model** (honoring upstream `retry-after`, capped at 6 h; default `90_000` ms otherwise), so every other model on that exit stays usable. Optional async rotation of that worker runs once it is idle (`activeStreams === 0`).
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

Then export the pool and start the proxy:

```bash
export WARP_PROXIES=http://127.0.0.1:40001,http://127.0.0.1:40002,http://127.0.0.1:40003,http://127.0.0.1:40004,http://127.0.0.1:40005
bun run start
```

On startup open-proxy checks every configured worker endpoint and **spawns any `wireproxy` that is not already listening** (`src/worker-supervisor.ts`), recording a `<config>.pid` file. Workers that are already up are left alone, so restarting the proxy never restarts healthy tunnels; 429 rotation replaces a worker in place. A worker only needs `WIREPROXY_BIN` or `wireproxy` on `PATH`. You can still spawn them yourself (`setup-warp-pool.ts --start`, or one process per config):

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

The free tier's quota is per exit IP, so a spent exit only recovers with a fresh WARP identity. open-proxy ships `scripts/rotate-worker.sh` (backed by `scripts/rotate-worker.ts`) for this: it registers a new Cloudflare WARP device, rewrites **that** worker's `wireproxy` TOML on the same listener port (mode `0600`), and restarts only that `wireproxy` process. Other workers and their active SSE streams are untouched.

Enable it with (run from the repo root, or use an absolute path):

```bash
export WARP_ROTATE_CMD=./scripts/rotate-worker.sh   # Linux / macOS
```

On Windows use the `.cmd` shim:

```powershell
$env:WARP_ROTATE_CMD = ".\\scripts\\rotate-worker.cmd"
```

open-proxy passes `WIREPROXY_CONFIG`, `WARP_WORKER_ID`, and `WARP_PROXY_URL` in the environment and runs the command asynchronously only when `activeStreams === 0`. When `WARP_PROXIES` is set, the worker URL is matched back to its generated TOML so `WIREPROXY_CONFIG` is populated. On success the worker's old exit cooldowns are cleared and it returns to the pool with fresh quota.

Registrations are serialized across workers with a lock file (`warp-pool/rotate.lock`) and a shared beat (`WARP_ROTATE_BEAT_MS`, default `1500` ms), so a wave of `429`s rotates one worker at a time instead of bursting Cloudflare's registration API (`Error 1015`). Rotation needs `wireproxy` on `PATH` (or `WIREPROXY_BIN`) and `bun`; it uses `wgcf` when available and falls back to the registration API. Workers started by `setup-warp-pool.ts --start` and by the rotation script get a `<config>.pid` file, which is how the old process is found on Windows (where `pgrep` does not exist); on Unix a command-line match is still used for workers started before pidfiles existed.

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
| `WARP_COOLDOWN_429_MS` | `90000` | Per-worker, per-model cooldown after `429` when upstream gives no `retry-after` |
| `WARP_COOLDOWN_403_MS` | `30000` | Per-worker cooldown after `403` |
| `WARP_ROTATE_CMD` | unset | Per-worker async rotation command after `429`; use `./scripts/rotate-worker.sh` (Linux/macOS) or `.\\scripts\\rotate-worker.cmd` (Windows) |
| `WARP_ROTATE_BEAT_MS` | `1500` | Minimum gap between WARP registrations across workers |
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
- `scripts/rotate-worker.ts` / `.sh` / `.cmd` — per-worker WARP identity rotation (`WARP_ROTATE_CMD`).
- `zen-proxy.mjs` — HTTP server, API translation, and integration of the egress pool.

## License

MIT. This project is a fork of [zen-proxy](https://github.com/12errh/zen-proxy), also MIT licensed. See [LICENSE](LICENSE).

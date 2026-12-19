# Performance budgets and capacity model

Measured on 2026-11-10 with `scripts/perf/load-test.ts` and a process cold-start probe, on a
2-vCPU Linux x64 host with Node.js 22.23.4. SAP was replaced by a local stub on 127.0.0.1 that
answers immediately, so the numbers describe the server's own cost; real SAP latency adds to every
call. The load generator, the server and the stub shared the same two vCPUs, so throughput and
latency are conservative.

Reproduce:

```bash
node --expose-gc --import tsx scripts/perf/load-test.ts --seconds 10 --clients 16
```

## Budgets

| Budget | Limit | Measured | Notes |
|---|---|---|---|
| Cold start to listening (six domains, warm-up included) | ≤ 1,000 ms | 398 ms median of 9 (`main`: 335 ms, without warm-up after start) | The HTTP entry points now load and register every domain once before listening, so the first session is fast and a broken domain is reported at start-up. |
| First session after start | — | not measured separately; expected ≈ construction time below | Without warm-up the first session paid the module loading (248 ms measured). |
| New session construction (46 tools, 21 resources, 17 prompts) | p95 ≤ 25 ms | p50 2.2 ms, p95 9.4 ms | `createServer({ runtime })` per session, and per request with `MCP_STATELESS=true`. Measured for 2.0.0. |
| Heap per idle session | ≤ 512 KiB | 284 KiB | 200 sessions, in-memory transport, after GC. |
| Tool-pipeline overhead (authorization, redaction, error mapping, MCP framing) | mean ≤ 2 ms | +0.54 ms mean | In-memory MCP call minus direct client call. |
| Streamable HTTP, 16 concurrent clients, instant upstream | 0 errors, p95 ≤ 150 ms | 0 errors, 330 calls/s, p50 44 ms, p95 75 ms, p99 109 ms | Load generator in the same process. |
| CPU per call (server + load generator + stub) | — | 3.7 ms | Upper bound for the server's share. |
| Idle RSS of the HTTP server | — | 90 MiB | Six domains configured. |

## Capacity model (per instance)

- **Memory**: RSS ≈ 90 MiB + 0.3 MiB × open sessions. With the default `MCP_MAX_SESSIONS=1000`
  plan for about 400 MiB; a 512 MiB container limit leaves headroom for in-flight bodies
  (`SAP_MAX_RESPONSE_BYTES` caps each upstream body at 16 MiB, `SAP_MAX_CONCURRENCY` caps how many
  are in flight per domain). For a 256 MiB limit set `MCP_MAX_SESSIONS` to about 400.
- **CPU**: at most ≈ 3.7 ms per call measured end to end on shared vCPUs, i.e. several hundred
  calls per second per vCPU before SAP latency is considered.
- **Upstream-bound throughput**: each domain serves at most `SAP_MAX_CONCURRENCY` (16) calls at a
  time, so throughput per domain ≈ 16 ÷ SAP latency (≈ 53 calls/s at 300 ms). Further calls wait
  in the bulkhead queue (`SAP_MAX_QUEUE`, 64) and are then rejected with `CONCURRENCY_LIMIT`.
- **Per session**: `MCP_MAX_CONCURRENT_TOOL_CALLS` (8) calls in parallel.
- **Scale-out**: sessions are held in process memory; run more replicas behind a gateway with
  session affinity on `Mcp-Session-Id` (ADR 0004). One SAP tenant per process.

## Connection reuse

Upstream calls use Node's built-in `fetch` (undici). Its global dispatcher keeps connections alive
and pools them per origin by default; the number of concurrent connections per SAP domain is
bounded explicitly by the domain bulkhead (`SAP_MAX_CONCURRENCY`), plus one in-flight OAuth2 and
one CSRF handshake. Operators who need different pooling (for example a proxy dispatcher) can pass
a custom `fetch` through `createRuntime(config, { fetch })`. A direct `undici` dependency was not
added: the defaults already provide keep-alive pooling and the bulkhead provides the explicit bound.

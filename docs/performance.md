# Performance budgets and capacity model

Measured on 2026-11-10 with `scripts/perf/load-test.ts` and a process cold-start probe, on a
2-vCPU Linux x64 host with Node.js 22.23.4. SAP was replaced by a local stub on 127.0.0.1 that
answers immediately, so the numbers describe the server's own cost; real SAP latency adds to every
call. The load generator, the server and the stub shared the same two vCPUs, so throughput and
latency are conservative.

Reproduce:

```bash
node --expose-gc --import tsx scripts/perf/load-test.ts --seconds 10 --clients 16
node --expose-gc --import tsx scripts/perf/load-test.ts --seconds 10 --clients 16 --protocol 2026-07-28
node --expose-gc --import tsx scripts/perf/load-test.ts --seconds 10 --clients 16 --audit <absolute path of a file>
```

## Budgets

| Budget | Limit | Measured | Notes |
|---|---|---|---|
| Cold start to listening (six domains, warm-up included) | ≤ 1,000 ms | 398 ms median of 9 (`main`: 335 ms, without warm-up after start) | The HTTP entry points now load and register every domain once before listening, so the first session is fast and a broken domain is reported at start-up. |
| First session after start | — | not measured separately; expected ≈ construction time below | Without warm-up the first session paid the module loading (248 ms measured). |
| New server construction (56 tools, 21 resources, 17 prompts) | p95 ≤ 25 ms | p50 1.9 ms, p95 9.0 ms | `createServer({ runtime })` per session, and per request for MCP 2026-07-28 and with `MCP_STATELESS=true`. Includes building the tool list for the caller ([ADR 0013](adr/0013-tool-visibility-and-payload-access.md)). Measured on 2026-12-19 with the MCP SDK 2. |
| Heap per idle session | ≤ 512 KiB | 430 KiB | 200 sessions, in-memory transport, after GC. Measured on 2026-12-26, with the output schemas of nine tools (3.3.0: 403 KiB). |
| Tool-pipeline overhead (authorization, redaction, error mapping, MCP framing) | mean ≤ 2 ms | +0.38 ms mean | In-memory MCP call minus direct client call. Measured on 2026-12-19. |
| The same with audit records in a file ([ADR 0017](adr/0017-agent-audit-records.md)) | mean ≤ 2 ms | +0.87 ms mean | `--audit <file>`, a call that reads. A change also waits until its record is on the disk: 12 ms in the median, 18 ms at p95 (ext4 on a virtual disk). Measured on 2026-12-24. |
| Streamable HTTP, 16 concurrent clients with a session each (MCP 2025-11-25), instant upstream | 0 errors, p95 ≤ 150 ms | 0 errors, 432 calls/s, p50 33 ms, p95 60 ms, p99 89 ms | Load generator in the same process. Measured on 2026-12-19. |
| Streamable HTTP, 16 concurrent clients of MCP 2026-07-28 (a server per request), instant upstream | 0 errors, p95 ≤ 150 ms | 0 errors, 196 calls/s, p50 77 ms, p95 114 ms, p99 180 ms | `--protocol 2026-07-28`. Load generator in the same process. Measured on 2026-12-19. |
| CPU per call (server + load generator + stub) | — | 2.8 ms in a session, 6.6 ms for MCP 2026-07-28 | Upper bound for the server's share. Measured on 2026-12-19. |
| Idle RSS of the HTTP server | — | 90 MiB | Six domains configured. |

## Capacity model (per instance)

- **Memory**: RSS ≈ 90 MiB + 0.3 MiB × open sessions. With the default `MCP_MAX_SESSIONS=1000`
  plan for about 400 MiB; a 512 MiB container limit leaves headroom for in-flight bodies
  (`SAP_MAX_RESPONSE_BYTES` caps each upstream body at 16 MiB, `SAP_MAX_CONCURRENCY` caps how many
  are in flight per domain). For a 256 MiB limit set `MCP_MAX_SESSIONS` to about 400.
- **Request bodies**: a body with very many small values needs 50 to 80 times its size while the server reads it, any
  other one much less. `MCP_MAX_BODY_BYTES` is 10 MiB by default, which fits 1 GiB; for 512 MiB set 2 MiB. Measured on
  2026-12-26 with a list of empty objects and with an object of as many names.
- **CPU**: at most ≈ 2.8 ms per call in an open session and ≈ 6.6 ms per request of MCP
  2026-07-28, measured end to end on shared vCPUs. A 2026-07-28 request costs more because the
  server that answers it is built for that request; it needs no session memory in exchange. Either
  way that is more than a hundred calls per second per vCPU before SAP latency is considered.
- **Upstream-bound throughput**: each domain serves at most `SAP_MAX_CONCURRENCY` (16) calls at a
  time, so throughput per domain ≈ 16 ÷ SAP latency (≈ 53 calls/s at 300 ms). Further calls wait
  in the bulkhead queue (`SAP_MAX_QUEUE`, 64) and are then rejected with `CONCURRENCY_LIMIT`.
- **Request rate**: each domain sends at most `SAP_RATE_LIMIT_PER_MINUTE` (600) requests a minute
  after a burst of `SAP_RATE_LIMIT_BURST` (50), which is 10 requests a second sustained. This is
  the lower of the two bounds unless SAP answers slower than 1.6 s. The load test runs with the
  limit off.
- **Per session**: `MCP_MAX_CONCURRENT_TOOL_CALLS` (8) calls in parallel.
- **Scale-out**: requests of MCP 2026-07-28 can go to any replica. Sessions of clients of the
  earlier revisions are held in process memory: run the replicas behind a gateway with session
  affinity on `Mcp-Session-Id`, or set `MCP_STATELESS=true` (ADR 0004). One SAP tenant per process.

## Connection reuse

Upstream calls use Node's built-in `fetch` (undici). Its global dispatcher keeps connections alive
and pools them per origin by default; the number of concurrent connections per SAP domain is
bounded explicitly by the domain bulkhead (`SAP_MAX_CONCURRENCY`), plus one in-flight OAuth2 and
one CSRF handshake. Operators who need different pooling (for example a proxy dispatcher) can pass
a custom `fetch` through `createRuntime(config, { fetch })`. A direct `undici` dependency was not
added: the defaults already provide keep-alive pooling and the bulkhead provides the explicit bound.

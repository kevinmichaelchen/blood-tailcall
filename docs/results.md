# Results

Measured on 31 December 2026: Apple M1 Pro (10 cores, 16 GB), Blood 0.0.28, Tailcall 1.6.14 (the published macOS binary).

## Speed

`bench/run.py` starts both servers with the configuration of Tailcall's own benchmark and a local Go mock. They take turns under load from `oha` with 100 connections, five rounds of one second each after a warm-up. Numbers are medians. The range is the slowest and fastest round. Raw data is in [bench/results.json](../bench/results.json).

| Case | Server | Requests/s (range) | p50 / p99 / p99.9 ms | CPU per request | Upstream calls per request | Memory |
|---|---|---|---|---|---|---|
| N+1 (their benchmark) | **ours** | **50,377** (48,821–52,874) | 1.93 / 2.66 / 9.11 | 46 µs | 0.11 | 25 MB |
| | Tailcall | 43,944 (41,006–44,450) | 2.24 / 3.30 / 11.86 | 71 µs | 0.11 | 63 MB |
| N+1, 300 different queries | **ours** | **45,710** (45,136–47,170) | 2.18 / 3.37 / 4.43 | 93 µs | 0.25 | 55 MB |
| | Tailcall | 9,812 (8,997–9,975) | 10.31 / 17.60 / 20.27 | 839 µs | 0.34 | 173 MB |
| N+1 with `batchKey` | **ours** | **17,393** (16,613–18,831) | 5.69 / 9.09 / 24.96 | 163 µs | 2.00 | 35 MB |
| | Tailcall | 2,453 (2,378–2,615) | 39.87 / 63.81 / 71.87 | 2,036 µs | 0.24 | 356 MB |
| N+1 without `dedupe`, 1 connection | **ours** | **2,940** (2,902–3,113) | 0.33 / 0.54 / 0.72 | 205 µs | 11 | 7 MB |
| | Tailcall | 481 (439–495) | 2.01 / 3.27 / 8.72 | 4,938 µs | 101 | 74 MB |
| `posts` | ours | 67,471 (67,049–68,178) | 1.47 / 2.21 / 3.19 | 32 µs | 0.01 | 57 MB |
| | Tailcall | 68,184 (67,905–68,713) | 1.45 / 2.34 / 3.46 | 50 µs | 0.01 | 176 MB |
| `greet` (constant) | ours | 80,970 (80,364–81,298) | 1.21 / 1.46 / 2.44 | 23 µs | 0 | 57 MB |
| | **Tailcall** | **85,254** (84,191–85,569) | 1.16 / 1.39 / 2.29 | 30 µs | 0 | 176 MB |

How to read this:

- **We win on N+1**: by 15% in Tailcall's own benchmark, and by 4.7 times when the queries are not all the same.
- **`posts` is a tie and `greet` is 5% behind.** The load generator, the mock and the server share ten cores, and the generator is probably the limit there. We use less CPU per request in both.
- **The goal in the plan was to beat Tailcall on `posts`. In requests per second that is not met**, only in CPU and memory.
- "Without `dedupe`" is not equal work: we merge equal calls inside one query, and Tailcall does not. With 100 connections Tailcall ran out of local ports and stalled, so that case uses one.
- With `batchKey` Tailcall merges calls of different clients and we do not, so we put more load on the upstream.
- p99.9 moves a lot between runs: for N+1 an earlier run had 10.3 ms for us and 4.6 ms for Tailcall. It supports no conclusion.
- Memory is at the end of each case and includes the cases before it with the same configuration.
- One machine, a local network and a small mock. Real upstream latency would hide most of these differences.

### Cost of tracing

Measured the same way on 31 December 2026, one build against another of this server.

| Case | Before tracing | Tracing, `@telemetry` off | `@telemetry` on |
|---|---|---|---|
| N+1 | 54,459 | 53,905 | 53,797 |
| N+1, 300 different queries | 46,537 | 47,142 | 43,092 |
| `posts` | 70,644 | 70,089 | 69,745 |
| `greet` | 82,636 | 82,626 | 80,728 |
| N+1 without `dedupe`, 1 connection | 3,041 | 3,017 | 2,945 |
| N+1 with `batchKey` | 18,389 | 17,500 | 17,484 |

- **The server that runs in the first place gets up to 4% less**, also when both are the same binary (`batchKey`: 17,343 and 18,057). The first column was always in second place. After swapping the places the `batchKey` gap swapped too. So with telemetry off there is no cost that this method can see. In the tables above, ours had the first place, so this bias works against us.
- With telemetry on, the clearest cost is 8% with 300 different queries, and about 7% more CPU without `dedupe`. Memory roughly doubles under full load (53 MB against 25 MB for N+1), because of waiting spans.
- No spans were lost: 161,007 requests for `greet` in two seconds gave 161,007 spans at the mock collector.

## Correctness

**Tailcall's own tests.** `tests/conformance/execution.ts` runs the 296 cases of the fork at `9bany/tailcall` against both servers. 162 requests reached both:

| Result | Requests |
|---|---|
| Same data, and errors in the same cases | 86 |
| Same values, other scalar kinds (`"7"` instead of `7`) | 27 |
| Contents of a predefined scalar that we do not check | 21 |
| Both report an error, and we keep the other fields | 11 |
| We refuse a query that is not valid | 11 |
| Introspection in another order | 2 |
| Other, each one looked at | 4 |

The last four: a default value that misses a required field, two cases of text turned into numbers, and a batch with a null key.

Of the cases that got no request: 90 use features we do not have yet, 52 have no request, 14 are skipped by Tailcall. 59 invalid configurations are refused by us too, 3 are accepted. We refuse 9 that Tailcall accepts: 7 use an output type as input, and 2 use forms of `batchKey` that we do not have yet.

**The temporal-saga-grpc configuration.** `tests/conformance/config.ts` sends 22 requests to both servers, with mock upstreams, and compares answers and upstream calls. 19 are the same. In the other three we make one call instead of two for the same address, encode a `/` in an ID, and refuse an unknown field. That comparison did not use the real services. A later run of commit `9d22dcf` did, with Temporal, the Collector and Jaeger: one mutation gave one connected trace of 18 spans ([#159](https://github.com/kevinmichaelchen/temporal-saga-grpc/pull/159)). A browser as the client is untested.

## Hostile input

- `tests/hostile.py`: broken and endless requests, recursive and huge queries, and upstreams that lie, hang, or send garbage. No crash, no hang, 72 MB at the end.
- `tests/sharing.ts`: 137,867 overlapping requests from 100 clients, with failing upstreams and clients that leave early. No wrong answer.

- `tests/leak.py`: an earlier build had a bug here. With `dedupe` and forwarded headers, a crafted body could pass for another client's request and get that client's answer. It is fixed, and this test covers it.

This is testing, not a security review.

## What Blood made hard

- **No GraphQL, and no async functions.** The parser, validator, planner and event loop are all written here, about 6,000 lines with tests.
- **Ownership is strict.** A value that borrows from another cannot be stored beside it while that one changes, so the schema, query and plan travel as separate parameters everywhere. There are no reference-counted pointers, so shared JSON documents need hand-written counting.
- **A trap ends the process.** All arithmetic and indexing on outside data needs care that Rust would contain in one task.
- **TLS is unaudited**, so `https://` upstreams are refused.

What helped: compiler errors usually name the fix, a release build takes about 11 seconds, and the binary is 1 MB against 18 MB.

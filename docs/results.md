# Results

Measured on 31 December 2026: Apple M1 Pro (10 cores, 16 GB), Blood 0.0.28, Tailcall 1.6.14 (the published macOS binary).

## Speed

`bench/run.py` starts both servers with the configuration of Tailcall's own benchmark and a local Go mock. They take turns under load from `oha` with 100 connections, five rounds of one second each after a warm-up. Numbers are medians. The range is the slowest and fastest round. Raw data is in [bench/results.json](../bench/results.json).

| Case | Server | Requests/s (range) | p50 / p99 / p99.9 ms | CPU per request | Upstream calls per request | Memory |
|---|---|---|---|---|---|---|
| N+1 (their benchmark) | **ours** | **51,461** (47,407–53,550) | 1.93 / 2.47 / 3.56 | 45 µs | 0.11 | 29 MB |
| | Tailcall | 43,163 (42,763–44,726) | 2.31 / 3.23 / 4.20 | 70 µs | 0.11 | 65 MB |
| N+1, 300 different queries | **ours** | **44,754** (44,235–45,515) | 2.22 / 3.56 / 4.28 | 102 µs | 0.25 | 73 MB |
| | Tailcall | 9,792 (9,639–9,926) | 10.30 / 17.40 / 19.96 | 851 µs | 0.34 | 169 MB |
| N+1 with `batchKey` | **ours** | **16,231** (16,039–17,017) | 5.96 / 12.52 / 25.53 | 177 µs | 2.00 | 41 MB |
| | Tailcall | 2,432 (2,287–2,472) | 40.36 / 63.38 / 70.06 | 2,050 µs | 0.24 | 366 MB |
| N+1 without `dedupe`, 1 connection | **ours** | **2,830** (2,811–2,854) | 0.34 / 0.57 / 0.72 | 223 µs | 11 | 9 MB |
| | Tailcall | 479 (461–484) | 2.04 / 2.68 / 4.34 | 5,140 µs | 101 | 76 MB |
| `posts` | ours | 66,021 (65,333–66,720) | 1.51 / 2.25 / 3.13 | 34 µs | 0.01 | 75 MB |
| | Tailcall | 66,991 (66,564–67,384) | 1.47 / 2.34 / 3.30 | 51 µs | 0.01 | 169 MB |
| `greet` (constant) | ours | 78,232 (76,126–78,527) | 1.26 / 1.51 / 2.55 | 25 µs | 0 | 75 MB |
| | **Tailcall** | **82,178** (80,678–83,338) | 1.20 / 1.46 / 2.43 | 31 µs | 0 | 169 MB |

How to read this:

- **We win on N+1**: by 19% in Tailcall's own benchmark, and by 4.6 times when the queries are not all the same.
- **`posts` is a tie (1% behind) and `greet` is 5% behind.** The load generator, the mock and the server share ten cores, and the generator is probably the limit there. We use less CPU per request in both.
- **The goal in the plan was to beat Tailcall on `posts`. In requests per second that is not met**, only in CPU and memory.
- "Without `dedupe`" is not equal work: we merge equal calls inside one query, and Tailcall does not. With 100 connections Tailcall ran out of local ports and stalled, so that case uses one.
- With `batchKey` Tailcall merges calls of different clients and we do not, so we put more load on the upstream.
- p99.9 moves a lot between runs: for N+1 three runs had 10.3, 9.1 and 3.6 ms for us. It supports no conclusion.
- All of this is plain HTTP/1.1 and JSON. **HTTPS, HTTP/2, gRPC and scripts were not measured.**
- Memory is at the end of each case and includes the cases before it with the same configuration.
- One machine, a local network and a small mock. Real upstream latency would hide most of these differences.

### Cost of the later features

gRPC, GraphQL upstreams, HTTPS, scripts and the rest made the binary grow from 1.1 MB to 11.7 MB, mostly BloodJS (about 6 MB) and AWS-LC (about 3 MB). Tailcall's has 18 MB. Against the last build without them, in both orders and with three rounds each, N+1 without `dedupe` is 3 to 4% slower. The other cases are between 1% slower and 3% faster, which this method cannot tell from no change. Memory is up to 15 MB higher.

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

**Tailcall's own tests.** `tests/conformance/execution.ts` runs the 296 cases of the fork at `9bany/tailcall` against both servers.

| Requests | Result |
|---|---|
| 232 | Same data, and errors in the same cases |
| 45 | Same values, other scalar kinds (`"7"` instead of `7`) |
| 30 | Both report an error, and we keep the other fields |
| 18 | We refuse a query that is not valid |
| 15 | Like the test or like 1.6.14, which disagree with each other |
| 4 | Contents of a predefined scalar that we do not check |
| 3 | Introspection in another order |
| 6 | Different, each one looked at |

The last six: a mock that only accepts Tailcall's exact text of a query, an enum alias, a default for an argument that Tailcall misses (twice), text that Tailcall turns into numbers, and a batch with a null key. All are in [differences.md](differences.md).

A few requests move between the first and the fifth row from run to run, because 1.6.14 does not always give the same answer.

Of the configurations that got no request: 52 cases have none, 14 are skipped by Tailcall, 2 use something we do not support (`showcase`, Apollo). 56 invalid ones are refused by us too, and 6 are accepted. We refuse 8 that Tailcall accepts: 7 use an output type as input, and one takes the port of a server from an argument.

**The temporal-saga-grpc configuration.** `tests/conformance/config.ts` sends 22 requests to both servers, with mock upstreams, and compares answers and upstream calls. 19 are the same. In the other three we make one call instead of two for the same address, encode a `/` in an ID, and refuse an unknown field. That comparison did not use the real services. A later run of commit `9d22dcf` did, with Temporal, the Collector and Jaeger: one mutation gave one connected trace of 18 spans ([#159](https://github.com/kevinmichaelchen/temporal-saga-grpc/pull/159)). A browser as the client is untested.

**Connections.** `tests/secure.ts` (29 checks) covers HTTPS, certificates that are not trusted, HTTP/2, proxies and gRPC, and `tests/tracing.ts` (43 checks) covers telemetry.

The same cases with their settings in YAML and in JSON files (`FORMAT=yml`, `FORMAT=json`) fall into the same groups.

**Linux.** `scripts/linux.sh` builds on Ubuntu 24.04 (arm64) and runs the unit tests and the tests with real connections there. All pass. x86-64 is untested.

## Hostile input

- `tests/hostile.py`: broken and endless requests, recursive and huge queries, and upstreams that lie, hang, or send garbage. No crash, no hang, 91 MB at the end.
- `tests/sharing.ts`: 164,240 overlapping requests from 100 clients, with failing upstreams and clients that leave early. No wrong answer.
- `tests/leak.py`: a crafted body must not pass for another client's request and get that client's answer. Two bugs of this kind were found and fixed. The second one also mixed up replies of `@cache`, `httpCache` and `dedupe` in configurations with more than 128 hosts, and could do so for gRPC messages that differ in one byte.

- Builds with AddressSanitizer and ThreadSanitizer reported nothing under the same traffic.

This is testing, not a security review.

## What Blood made hard

- **No GraphQL, and no async functions.** The parser, validator, planner and event loop are all written here, about 15,000 lines with tests.
- **Ownership is strict.** A value that borrows from another cannot be stored beside it while that one changes, so the schema, query and plan travel as separate parameters everywhere. There are no reference-counted pointers, so shared JSON documents need hand-written counting.
- **A trap ends the process.** All arithmetic and indexing on outside data needs care that Rust would contain in one task.
- **Blood's own TLS is unaudited.** `https://` uses its binding to AWS-LC. The certificate checks around it are still Blood's.

What helped: compiler errors usually name the fix, a release build takes about 26 seconds, and the binary is 12 MB against 18 MB.

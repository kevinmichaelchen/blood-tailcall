# Research

Checked on 31 December 2026 with Blood 0.0.28 and Tailcall 1.6.14. "Observed" means I ran 1.6.14 and looked.

## What Tailcall did

Tailcall compiled `.graphql` files into a server. Directives said where each field's data comes from, so there was no resolver code.

| Area | Features | In this project |
|---|---|---|
| Core | `@server`, `@upstream`, `@http`, GraphQL parsing and execution | First scope |
| N+1 | `batchKey` to merge many IDs into one request, `dedupe` to share requests in flight | First scope |
| Tooling | `check`, which validates the config and counts N+1 problems | First scope |
| Constants | `@expr` | First scope, because their benchmark uses it |
| Other sources | `@grpc`, `@graphQL`, `@call`, `@js` | Second step, done |
| Schema editing | `@modify`, `@omit`, `@addField`, `@link`, `@alias`, `@discriminate` | Second step, done |
| Operations | `@cache`, `httpCache`, `@protected` and JWT or basic auth, `@telemetry`, CORS, Apollo tracing | Second step, done |

Tailcall's "JIT" is a query planner, not machine code. It turns a query into a tree of fields, runs the upstream calls, then builds the response in one pass.

The fork at `9bany/tailcall` (commit `0e04586`, 30 December 2024) is the newer of the two and has 296 files in `tests/execution`. Its schema matches the directives 1.6.14 accepted in my tests. The tests are snapshots of an in-process server with mocked upstreams.

### Where 1.6.14 departs from the GraphQL specification (observed)

| Input | Tailcall 1.6.14 | Specification |
|---|---|---|
| `{posts{...F}} fragment F on Post{id ...F}` | **The whole process crashes** with a stack overflow | Validation error |
| `{nope}` | `{"data":{}}`, even with `queryValidation: true` | Validation error |
| `{posts}` where posts are objects | `[{},{},{}]` | Validation error |
| `Int` field, upstream sends `"5"` | Returns `"5"` | Return an integer or a field error |
| `ID` field, upstream sends `7` | Returns `7` | Return the string `"7"` |
| One nullable field fails | `"data": null` for the whole response | Only that field becomes null |
| An upstream call fails | The error has no `path` | The error must have a `path` |
| Query with a syntax error | `"data": null` is present | `data` must be absent |

## What Blood offers

| Need | Status in 0.0.28 |
|---|---|
| HTTP/1.1 server and client | `http` package. Also exposes the parsers as plain functions over bytes |
| Connection reuse | Yes, in `http.Client.Reactor` |
| Concurrency | OS threads through `std.tasks`, and non-blocking sockets through `std.sys.Poll` (kqueue, epoll). No async functions |
| JSON | `std.json`, including a fast flat document |
| HTTP/2, protobuf, gRPC | `http` and `grpc` packages, both used. Messages are handled in `rpc`, because `proto` needs types at compile time |
| TLS | TLS 1.3, in Blood (unaudited) or through AWS-LC, which is used here |
| GraphQL | **Nothing.** The parser, validator and executor have to be written |

## What gets in the way

- There are no async functions, so one thread per waiting query would be the easy design, and a slow one. The alternative is an explicit event loop.
- A trap (out-of-bounds index, integer overflow) ends the whole process. Code that handles outside data must never trap.
- There is no TLS 1.2, so some `https://` servers cannot be reached.
- The language changes without backward compatibility. The toolchain version is pinned.

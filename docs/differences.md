# Differences from Tailcall 1.6.14

Found by sending the same requests to both servers. See [results.md](results.md) for how.

## We follow the specification

| Situation | Tailcall 1.6.14 | This server |
|---|---|---|
| Fragment that contains itself | The whole process crashes | Validation error |
| Unknown field, argument or wrong argument type | Accepted, the field is left out | Validation error |
| Object without a selection | `{}` | Validation error |
| One nullable field fails | All of `data` is null | Only that field is null, with its `path` |
| Upstream sends `"5"` for `Int`, `7` for `ID` or `String` | Passed on as it is | `5` and `"7"`, or a field error if it does not fit |
| Body is not valid JSON | Status 200 | Status 400 |
| Introspection lists | Sorted by name | In the order of the configuration |

A client that relied on an `ID` arriving as a number will notice the change.

## Safer on purpose

| Situation | Tailcall 1.6.14 | This server |
|---|---|---|
| `/`, `..` or `&` in an argument used in a URL | Goes in as it is: `org(id: "a/../b")` fetches `/orgs/b` | Encoded, so it stays one value. An argument that is just `..` is refused |
| Upstream connection fails | The error shows the upstream URL | The error does not |
| A string such as `"5"` in an `@expr` template | Becomes the number `5`, or any other JSON it spells | Stays text. So `body: "{\"x\": {{.args.x}}}"` gives a string here, use `body: {x: "{{.args.x}}"}` |
| Upstream redirects | Followed | Field error |

## Fewer upstream calls

- Equal `GET` calls inside one query are made once, also without `dedupe: true`. Tailcall makes 101 calls for the N+1 query, and we make 11.
- Tailcall merges the `batchKey` calls of different clients into one. We merge within one query only, so a busy batched endpoint gets **more** calls from us (2 per query, against about 0.25).
- Batch items with a null key get null and are not asked for. Tailcall sends an empty `id=`.

## Tracing

- `traceparent`, `tracestate` and `baggage` are always passed on. Tailcall 1.6.14 sends `traceparent` only with `@telemetry`, and never `baggage`.
- `@telemetry` exports traces over OTLP/HTTP, not gRPC, and no metrics or logs. Port 4317 is refused. See [telemetry.md](telemetry.md).

## Not supported yet

These stop the start with an error that names the directive or option:

- `@grpc`, `@graphQL`, `@call`, `@js`, `@link`, `@modify`, `@omit`, `@addField`, `@cache`, `@protected`, and the other directives under "Later" in [research.md](research.md)
- Interfaces and unions
- `https://` upstreams
- `batchKey` on requests with a body, or with more than one query parameter per key

These give a warning at the start:

- `httpCache`: replies are not cached.
- `Email`, `PhoneNumber`, `Date`, `Int8` to `UInt128` and similar: Tailcall checks what is inside, we pass it on.

These are quiet, and are gaps:

- Options that only tune Tailcall have no effect: `enableJIT`, `pipelineFlush`, `verifySSL`, `tcpKeepAlive`, `keepAliveInterval`, `keepAliveTimeout`, `keepAliveWhileIdle`, and the length of `batch.delay`.
- Default values in the configuration that miss a required field are not reported.
- Redefining a built-in scalar, `query:` with one object instead of a list, and `@expr` bodies that miss a required field are accepted. Tailcall refuses them.

An output `type` used as an argument type is refused, as the specification asks. 1.6.14 accepts it.

## Several configuration files

1.6.14 uses the `port` of the **first** file only. With `server.graphql` last, it listens on 8000 whatever that file says. We use the port wherever it is set.

It also ignored `@telemetry`, without a word, when that was in the last of several files, and used it in the first. We use it in either place. Seen while connecting temporal-saga-grpc ([#159](https://github.com/kevinmichaelchen/temporal-saga-grpc/pull/159)).

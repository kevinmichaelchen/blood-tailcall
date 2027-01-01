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
| Enum value with `@alias` | The alias is returned | The name in the schema is returned |
| `ID` argument sent to another GraphQL server | `4`, as it was written | `"4"` |
| Argument with a default, used through `@call` or a nested field | Can fail as missing | The default is used |
| `@protected` field without a login | All of `data` is null | Only that field is null |

A client that relied on an `ID` arriving as a number will notice the change.

## Safer on purpose

| Situation | Tailcall 1.6.14 | This server |
|---|---|---|
| `/`, `..` or `&` in an argument used in a URL | Goes in as it is: `org(id: "a/../b")` fetches `/orgs/b` | Encoded, so it stays one value. An argument that is just `..` is refused |
| Upstream connection fails | The error shows the upstream URL | The error does not |
| A string such as `"5"` in an `@expr` template | Becomes the number `5`, or any other JSON it spells | Stays text. So `body: "{\"x\": {{.args.x}}}"` gives a string here, use `body: {x: "{{.args.x}}"}` |
| Upstream redirects | Followed | Field error |
| TLS 1.2 upstreams, `verifySSL: false` | Allowed | Refused. The TLS library only has 1.3. Use `SSL_CERT_FILE` to trust your own certificate |
| The host of an address comes from an argument | Allowed | Refused at the start |
| `.htpasswd` with a bcrypt cost over 12 | Allowed | Refused, because the check runs in the event loop and would hold up other clients |
| RSA keys that are too small, shared secrets under 32 bytes | Not tested | Refused at the start |

## Fewer upstream calls

- Equal `GET` calls inside one query are made once, also without `dedupe: true`. Tailcall makes 101 calls for the N+1 query, and we make 11.
- Tailcall merges the `batchKey` calls of different clients into one. We merge within one query only, so a busy batched endpoint gets **more** calls from us (2 per query, against about 0.25).
- Batch items with a null key get null and are not asked for. Tailcall sends an empty `id=`.

## gRPC

- 64-bit integers are strings in JSON, as the protobuf JSON format asks.
- Every proto3 scalar is written, also when it has its default. Maps are sorted by key.
- A nullable gRPC field behind a non-null GraphQL field is accepted. Tailcall refuses the configuration, we report a field error if the value is really missing.
- An import that is not found is fine if the file was loaded under another name.
- Messages over 64 MiB and files with `features = {..}` written as one block are refused.

## Scripts

Scripts run in [BloodJS](https://github.com/bona-sh/bloodjs), an interpreter written in Blood, with one copy for each event loop.

- One call may take 1 second (`script.timeout`), 20 million steps and 32 MB. Then the field fails, and the server goes on.
- Only `function f(..)` and `var f` can be called from the configuration, not `const f`. A name that does not exist stops the start.
- Callbacks of promises never run. There is no `eval`, `performance`, `queueMicrotask` or `SharedArrayBuffer`, and `Date` is in UTC.
- `onRequest` sees a batch as one request. Tailcall runs it before the batch is made.

## Connections

- HTTP/2 connections carry one request at a time. Many calls at once need as many connections.
- Clients reach this server with plain HTTP/1.1 only. Put a proxy in front for HTTPS.
- The reply has no `cache-control` if one of the upstream replies had none.

## Telemetry

- `traceparent`, `tracestate` and `baggage` are always passed on. Tailcall 1.6.14 sends `traceparent` only with `@telemetry`, and never `baggage`.
- OTLP goes over HTTP, not gRPC. Port 4317 is refused. See [telemetry.md](telemetry.md).

## Not supported

These stop the start with an error that names the option:

- `showcase` and `responseValidation`
- The export to Apollo Studio, and Prometheus in its protobuf format
- Serving HTTPS or HTTP/2 to clients

These do not exist here:

- `tailcall gen`, which makes a configuration from existing APIs, and `tailcall init`
- The versions of Tailcall for AWS Lambda and Cloudflare Workers

These are quiet:

- Options that only tune Tailcall have no effect: `enableJIT`, `pipelineFlush`, `tcpKeepAlive`, `keepAliveInterval`, `keepAliveTimeout`, `keepAliveWhileIdle`, and the length of `batch.delay`.
- Some configurations that Tailcall refuses are accepted: redefining a built-in scalar, `query:` with one object instead of a list, templates that name an unknown member, and `@expr` bodies that miss a required field.

An output `type` used as an argument type is refused, as the specification asks. 1.6.14 accepts it.

## Several configuration files

An unknown option in a YAML or JSON file is an error, also at the top level. A name that appears twice is an error too.


1.6.14 uses the `port` of the **first** file only. With `server.graphql` last, it listens on 8000 whatever that file says. We use the port wherever it is set.

It also ignored `@telemetry`, without a word, when that was in the last of several files, and used it in the first. We use it in either place. Seen while connecting temporal-saga-grpc ([#159](https://github.com/kevinmichaelchen/temporal-saga-grpc/pull/159)).

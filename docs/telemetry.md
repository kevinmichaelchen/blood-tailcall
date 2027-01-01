# OpenTelemetry

## Trace context

Always on, no configuration needed. From each request the server reads the W3C headers and sends them on every upstream `@http` call, whatever the method.

| Header | What upstreams get |
|---|---|
| `traceparent` | The same trace. With `@telemetry` the parent is the span of the call, without it the client's own span, so that no trace points at a span nobody exported |
| `tracestate` | As it came. Dropped if `traceparent` is missing or not valid |
| `baggage` | As it came |

Without a valid `traceparent` the server starts a new trace, marked as sampled. A trace that the client marked as not sampled stays that way, and is not exported.

A header of the same name under `headers` of an `@http` wins.

**Baggage goes to every upstream in the configuration.** Do not put anything in it that one of them must not see.

## Export

```graphql
schema @telemetry(export: { otlp: { url: "http://localhost:4318" } }) { query: Query }
```

- **OTLP over HTTP or HTTPS**, as JSON. Tailcall uses gRPC. Port 4317 is therefore an error at the start that points to 4318. On any other port a gRPC-only collector shows up as the warning below.
- `/v1/traces` is added to the address if it is not there. `headers: [{key, value}]` works, also with `{{.env.NAME}}`.
- The service is called `tailcall`, or whatever `OTEL_SERVICE_NAME` says.
- `requestHeaders: ["x-tenant"]` adds these headers of the client to the request span. Do not list one that holds a secret.

| `export` | What it does |
|---|---|
| `otlp: {url, headers}` | Traces, metrics and logs to a collector |
| `stdout: {pretty}` | The same as JSON lines on standard output |
| `prometheus: {path}` | Metrics only, as text at `path` (default `/metrics`) |

Only one export is allowed. `apollo` is an error at the start.

### Traces

| Span | Kind | Name |
|---|---|---|
| Request | Server | `POST /graphql`, with the type and name of the operation |
| Upstream call | Client | `GET /orgs/{args.id}`, the path as the configuration has it. The real address is in `url.full`, including IDs and query parameters |
| Waited for another client's call | Internal | `GET /orgs/{args.id} (shared)` |

### Metrics

| Name | Counts |
|---|---|
| `http.server.request.count`, `http.server.request.duration` | Requests of clients |
| `http.client.request.count`, `http.client.request.duration` | Calls to upstreams, by route and status |
| `cache.hit_rate` | The part that `httpCache` answered, if it is on |

They are sent every 60 seconds, or every `OTEL_METRIC_EXPORT_INTERVAL` milliseconds. Prometheus writes the names with `_`.

### Logs

One record for each failed upstream call, tied to its span, and the `console` output of scripts.

## Shared calls

With `dedupe: true` one call can serve several clients. It belongs to the trace of the client that started it. Every other client still gets its own request span, **linked** to the work that answered it. So for those clients the upstream's spans are one link away and not in their own trace.

Batches (`batchKey`) only merge keys within one request, so they always belong to one trace.

**Calls with different baggage are never shared**, because the upstream would see the wrong client's. Baggage that differs for every user turns `dedupe` off in effect. `traceparent` has no such cost.

## When the collector is down

Each event loop sends its spans every second, or sooner once it has 512, on a connection that nothing waits for. If that fails the spans are gone and requests are not affected. The log says so once, and says how many were lost when it works again. At most 4 MiB of spans wait per loop. Up to a second of spans is lost when the process is stopped.

## Why the trace broke in temporal-saga-grpc#134

Tested with the released binaries and an upstream that prints its headers:

| Version | `@telemetry` | `traceparent` sent upstream |
|---|---|---|
| 0.46.2, current when the pull request was written | off, `stdout` or `otlp` | **Never** |
| 1.6.14 | off | No |
| 1.6.14 | `otlp` | Yes, in the client's trace |

So that version of Tailcall did not send the header, and nothing in the services behind it was at fault. Neither version sends `baggage`.

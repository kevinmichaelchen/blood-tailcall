// Trace context and OpenTelemetry export, seen from outside: what upstreams get, and what the
// collector gets.
//
//   bun tests/tracing.ts SERVER_BINARY
import http from "node:http";
import { freePort, start, type Running } from "./conformance/lib";

const exe = process.argv[2]!;
let failures = 0, checks = 0;
const check = (ok: unknown, what: string, detail?: unknown) => { checks++; if (!ok) { failures++; console.log("FAIL", what, detail === undefined ? "" : JSON.stringify(detail).slice(0, 900)); } };
const listen = (s: http.Server, port = 0) => new Promise<number>((r) => s.listen(port, "127.0.0.1", () => r((s.address() as any).port)));
const until = async (f: () => boolean, ms = 4000) => { const end = Date.now() + ms; while (!f() && Date.now() < end) await Bun.sleep(20); return f(); };

type Call = { path: string; headers: http.IncomingHttpHeaders };
let calls: Call[] = [];
const upstream = http.createServer((req, res) => {
  calls.push({ path: req.url!, headers: req.headers });
  setTimeout(() => res.writeHead(req.url === "/bad" ? 503 : 200, { "content-type": "application/json" }).end(JSON.stringify({ id: 1, bag: req.headers["baggage"] ?? "none" })), req.url === "/slow" ? 120 : 1);
});
const up = `http://127.0.0.1:${await listen(upstream)}`;

type Span = { traceId: string; spanId: string; parentSpanId?: string; name: string; kind: number; links?: { traceId: string; spanId: string }[]; status?: { code: number }; attributes: { key: string; value: any }[]; startTimeUnixNano: string; endTimeUnixNano: string };
let logs: any[] = [], metrics: any[] = [];
let spans: Span[] = [], exports: { headers: http.IncomingHttpHeaders; url: string; service: string }[] = [];
const collector = () => http.createServer((req, res) => {
  let body = ""; req.on("data", (d) => (body += d)); req.on("end", () => {
    const got = JSON.parse(body);
    for (const r of got.resourceLogs ?? []) for (const x of r.scopeLogs) logs.push(...x.logRecords);
    for (const r of got.resourceMetrics ?? []) for (const x of r.scopeMetrics) metrics = x.metrics;
    for (const r of got.resourceSpans ?? []) { exports.push({ headers: req.headers, url: req.url!, service: r.resource.attributes[0].value.stringValue }); for (const s of r.scopeSpans) spans.push(...s.spans); }
    res.writeHead(200, { "content-type": "application/json" }).end("{}");
  });
});
const attr = (s: Span, k: string) => { const v = s.attributes.find((a) => a.key === k)?.value; return v?.stringValue ?? (v && Number(v.intValue)); };

const config = (port: number, telemetry: string, rest = "") => `schema @server(port: ${port}, hostname: "127.0.0.1") @upstream(${rest || "timeout: 5"}) ${telemetry} { query: Query mutation: Mutation }
type Query {
  one(id: Int): R @http(url: "${up}/one/{{.args.id}}") two: R @http(url: "${up}/two") bad: R @http(url: "${up}/bad") gone: R @http(url: "http://127.0.0.1:1/x")
  slow: R @http(url: "${up}/slow", dedupe: true) own: R @http(url: "${up}/own", headers: [{key: "baggage", value: "set=here"}])
}
type Mutation { add(id: Int): R @http(url: "${up}/add", method: "POST", body: "{{.args}}") }
type R { id: Int bag: String }`.replaceAll("id: Int)", "id: Int!)");
async function serve(telemetry: string, rest = "", env: Record<string, string> = {}): Promise<Running | string> { const port = await freePort(); return start(exe, { "c.graphql": config(port, telemetry, rest) }, ["c.graphql"], env, port); }
const must = (s: Running | string) => { if (typeof s === "string") { console.log(s); process.exit(1); } return s; };
const ask = async (s: Running, query: string, headers: Record<string, string> = {}) => (await fetch(`http://127.0.0.1:${s.port}/graphql`, { method: "POST", headers, body: JSON.stringify({ query }), signal: AbortSignal.timeout(5000) })).json() as any;

const T = "0af7651916cd43dd8448eb211c80319c", P = "b7ad6b7169203331", parent = `00-${T}-${P}-01`;
const nth = (i: number) => `00-${i.toString(16).padStart(32, "a")}-${i.toString(16).padStart(16, "b")}-01`;

// Without telemetry the context passes through.
{
  const s = must(await serve(""));
  await ask(s, "{ one(id: 1) { id } two { id } }", { traceparent: parent, tracestate: "a=1,b=2", baggage: "user=7,team=x" });
  check(calls.length === 2 && calls.every((c) => c.headers.traceparent === parent && c.headers.tracestate === "a=1,b=2" && c.headers.baggage === "user=7,team=x"), "off: context passes through unchanged", calls);
  for (const bad of [undefined, "nonsense", `00-${"0".repeat(32)}-${P}-01`]) {
    calls = []; await ask(s, "{ one(id: 1) { id } two { id } }", bad ? { traceparent: bad, tracestate: "x=1" } : {});
    const t = calls.map((c) => String(c.headers.traceparent));
    check(t.length === 2 && t[0] === t[1] && /^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/.test(t[0]!) && t[0] !== parent && !calls[0]!.headers.tracestate, `off: starts a trace for ${bad}`, calls);
  }
  calls = []; await ask(s, "mutation { add(id: 1) { id } }", { traceparent: parent, baggage: "k=v" });
  check(calls[0]?.headers.traceparent === parent && calls[0]?.headers.baggage === "k=v", "off: POST carries it too", calls);
  calls = []; await ask(s, "{ own { id } }", { baggage: "k=v" });
  check(calls[0]?.headers.baggage === "set=here", "a header in the configuration wins", calls);
  s.stop();
  const f = must(await serve("", 'allowedHeaders: ["traceparent", "baggage"]'));
  calls = []; await ask(f, "{ two { id } }", { traceparent: parent, baggage: "k=v" });
  check(calls[0]?.headers.traceparent === parent && calls[0]?.headers.baggage === "k=v", "allowedHeaders does not send them twice", calls);
  f.stop();
}

// With telemetry there is one connected trace.
const c = collector(); const cp = await listen(c);
const telemetry = (port: number) => `@telemetry(export: {otlp: {url: "http://127.0.0.1:${port}", headers: [{key: "x-key", value: "{{.env.KEY}}"}]}})`;
{
  const s = must(await serve(telemetry(cp), "", { KEY: "secret", OTEL_SERVICE_NAME: "gateway" }));
  calls = []; await ask(s, "query Shop { one(id: 5) { id } bad { id } gone { id } }", { traceparent: parent, tracestate: "a=1" });
  await until(() => spans.length >= 4);
  const server = spans.find((x) => x.kind === 2)!, clients = spans.filter((x) => x.kind === 3);
  check(spans.length === 4 && spans.every((x) => x.traceId === T), "on: all spans are in the client's trace", spans);
  check(server?.parentSpanId === P && server.name === "POST /graphql" && attr(server, "graphql.operation.name") === "Shop" && server.status?.code === 2, "on: request span", server);
  check(clients.length === 3 && clients.every((x) => x.parentSpanId === server?.spanId), "on: calls are below the request", clients);
  const one = clients.find((x) => x.name === "GET /one/{args.id}");
  check(one && attr(one, "url.full") === `${up}/one/5` && attr(one, "http.response.status_code") === 200 && !one.status, "on: call span", one);
  check(calls.find((x) => x.path === "/one/5")?.headers.traceparent === `00-${T}-${one?.spanId}-01`, "on: the upstream continues from the call span", calls);
  check(clients.filter((x) => x.status?.code === 2).length === 2, "on: failed calls are marked", clients);
  check(spans.every((x) => BigInt(x.endTimeUnixNano) >= BigInt(x.startTimeUnixNano) && Math.abs(Number(BigInt(x.startTimeUnixNano) / 1000000n) - Date.now()) < 10000), "on: times are plausible", spans);
  check(exports[0]?.url === "/v1/traces" && exports[0].headers["x-key"] === "secret" && exports[0].service === "gateway", "on: export request", exports[0]);

  spans = []; calls = []; await ask(s, "{ two { id } }", { traceparent: `00-${T}-${P}-00` }); await ask(s, "{ nope }", { traceparent: nth(1) });
  await until(() => spans.length >= 1); await Bun.sleep(1300);
  check(spans.length === 1 && spans[0]!.traceId === nth(1).slice(3, 35) && calls[0]?.headers.traceparent === `00-${T}-${P}-00`, "on: an unsampled trace stays unsampled, a refused query has a span", { spans, calls });

  // One call for many clients, on several loops.
  spans = []; calls = []; await Promise.all(Array.from({ length: 30 }, (_, i) => ask(s, "{ slow { id } }", { traceparent: nth(i + 1) })));
  await until(() => spans.length >= 31);
  const main = spans.find((x) => x.kind === 3)!, servers = spans.filter((x) => x.kind === 2), starter = servers.find((x) => x.spanId === main?.parentSpanId)!;
  check(calls.length === 1 && calls[0]!.headers.traceparent === `00-${main?.traceId}-${main?.spanId}-01`, "shared: one call, in the trace of one client", { calls: calls.length });
  check(servers.length === 30 && new Set(servers.map((x) => x.traceId)).size === 30, "shared: every client has its own request span", servers.length);
  check(servers.filter((x) => x !== starter).every((x) => x.links?.[0]?.spanId === starter?.spanId && x.links[0].traceId === starter.traceId) && !starter?.links, "shared: the others link to the one that did the work", servers.slice(0, 3));

  // Different queries, same call.
  spans = []; calls = []; await Promise.all(Array.from({ length: 30 }, (_, i) => ask(s, `{ a${i}: slow { id } }`, { traceparent: nth(i + 1) })));
  await until(() => spans.length >= 60);
  const call = spans.find((x) => x.kind === 3)!, shared = spans.filter((x) => x.kind === 1);
  check(calls.length === 1 && shared.length === 29 && shared.every((x) => x.links?.[0]?.spanId === call?.spanId && spans.find((y) => y.spanId === x.parentSpanId)?.traceId === x.traceId), "shared: other queries link to the call", { calls: calls.length, shared: shared.length, one: shared[0] });

  // Baggage never crosses over.
  calls = []; const bags = await Promise.all(Array.from({ length: 60 }, (_, i) => ask(s, i % 2 ? "{ slow { bag } }" : `{ a${i}: slow { bag } }`, { baggage: `user=${i % 6}` }).then((r) => [i, Object.values(r.data)[0]] as const)));
  check(bags.every(([i, r]: any) => r.bag === `user=${i % 6}`), "baggage: every client gets the answer for its own", bags.slice(0, 4));
  check(calls.length === 6, "baggage: equal baggage still shares", calls.length);

  // The collector goes away and comes back.
  c.closeAllConnections(); await new Promise((r) => c.close(r)); spans = [];
  const before = performance.now(); for (let i = 0; i < 300; i++) { const r = await ask(s, "{ two { id } }"); if (r.data?.two?.id !== 1) { check(false, "down: requests work", r); break; } if (i % 100 === 99) await Bun.sleep(1100); }
  check(performance.now() - before < 8000, "down: requests stay fast");
  check(((await s.log()).match(/Telemetry is being lost/g) ?? []).length === 1, "down: said once", await s.log());
  const again = collector(); await listen(again, cp); await ask(s, "{ two { id } }"); await Bun.sleep(1400); await ask(s, "{ two { id } }"); await until(() => spans.length > 0);
  check(spans.length > 0, "back: spans arrive again"); await Bun.sleep(300);
  check(/Telemetry arrives again\. \d+ spans and log records were lost/.test(await s.log()), "back: says how many were lost", await s.log());
  s.stop(); again.closeAllConnections(); again.close();
}

// A collector that accepts and never answers.
{
  const mute = http.createServer(() => {}); const s = must(await serve(telemetry(await listen(mute)), "", { KEY: "k" }));
  let worst = 0; const end = Date.now() + 2500;
  while (Date.now() < end) { const t = performance.now(); const r = await ask(s, "{ two { id } }"); worst = Math.max(worst, performance.now() - t); if (r.data?.two?.id !== 1) { check(false, "mute: requests work", r); break; } }
  check(worst < 300, "mute: no request waits for the collector", worst); s.stop(); mute.closeAllConnections(); mute.close();
}

// Logs, metrics and the headers of clients.
{
  const k = collector(); const s = must(await serve(telemetry(await listen(k)).replace(/\)$/, ', requestHeaders: ["X-Tenant"])'), "", { KEY: "k", OTEL_METRIC_EXPORT_INTERVAL: "300" }));
  spans = []; logs = []; await ask(s, "{ one(id: 1) { id } gone { id } }", { traceparent: parent, "x-tenant": "acme" }); await ask(s, "{ two { id } }", { "x-other": "no" });
  await until(() => logs.length > 0 && spans.length >= 5 && metrics.some((m) => m.name === "http.server.request.count" && m.sum.dataPoints[0]?.asInt === "2"));
  const failed = spans.find((x) => x.status?.code === 2 && x.kind === 3);
  check(logs.length === 1 && logs[0].traceId === T && logs[0].spanId === failed?.spanId && /^GET \/x: /.test(logs[0].body.stringValue), "logs: a failed call, in its span", logs);
  check(spans.filter((x) => attr(x, "http.request.header.x-tenant") === "acme").length === 1 && spans.every((x) => !attr(x, "http.request.header.x-other")), "requestHeaders: on the request span", spans);
  const points = (n: string) => metrics.find((m) => m.name === n)?.[n.endsWith("count") ? "sum" : "histogram"].dataPoints ?? [];
  const label = (p: any, n: string) => p.attributes.find((x: any) => x.key === n)?.value, calls = points("http.client.request.count");
  check(points("http.server.request.count")[0]?.asInt === "2" && calls.length === 3 && calls.some((p: any) => label(p, "error.type")) && calls.some((p: any) => label(p, "http.route")?.stringValue === "/one/{args.id}"), "metrics: counts", metrics);
  const time = points("http.server.request.duration")[0]; check(time?.count === "2" && time.sum > 0 && time.bucketCounts.reduce((a: number, b: string) => a + Number(b), 0) === 2 && time.bucketCounts.length === time.explicitBounds.length + 1, "metrics: times", time);
  s.stop(); k.closeAllConnections(); k.close();
}
{
  const s = must(await serve('@telemetry(export: {prometheus: {path: "/stats"}})'));
  calls = []; await Promise.all(Array.from({ length: 50 }, () => ask(s, "{ two { id } bad { id } }", { traceparent: parent }))); await Bun.sleep(250);
  const r = await fetch(`http://127.0.0.1:${s.port}/stats`), text = await r.text();
  check(r.headers.get("content-type")?.startsWith("text/plain; version=0.0.4") && /http_server_request_count_total\{[^}]*\} 50\n/.test(text), "prometheus: requests", text);
  check(new RegExp(`http_client_request_count_total\\{[^}]*http_route="/bad",http_response_status_code="503"\\} ${calls.filter((c) => c.path === "/bad").length}\n`).test(text), "prometheus: calls", text);
  check(text.split("\n").every((l) => !l || /^# (HELP|TYPE) \S+ .+$|^\w+(\{(\w+="[^"]*",?)+\})? [\d.]+$/.test(l)), "prometheus: every line can be read", text);
  check(calls[0]?.headers.traceparent === parent, "prometheus: no spans, so the trace passes through"); s.stop();
}
for (const pretty of [false, true]) {
  const s = must(await serve(`@telemetry(export: {stdout: {pretty: ${pretty}}})`)); await ask(s, "{ two { id } }"); await Bun.sleep(1300);
  const text = await s.log(); check(text.includes(pretty ? '"resourceSpans": [\n' : '{"resourceSpans":[{') && text.includes("GET /two"), `stdout: spans, pretty ${pretty}`, text); s.stop();
}

// What is not supported stops the start.
for (const [t, want] of [
  ['@telemetry(export: {otlp: {url: "http://localhost:4317"}})', "4318"], ['@telemetry(export: {apollo: {apiKey: "x"}})', "Apollo Studio is not supported"],
  ['@telemetry(export: {prometheus: {format: protobuf}})', "only text"], ['@telemetry(export: {prometheus: {path: "m"}})', "must start with /"], ['@telemetry(requestHeaders: ["a b"])', "not the name of a header"], ['@telemetry(export: {otlp: {}})', "url is required"],
] as const) { const s = await serve(t); check(typeof s === "string" && s.includes(want), `refused: ${t}`, typeof s === "string" ? s : "started"); if (typeof s !== "string") s.stop(); }

upstream.closeAllConnections();
console.log(failures ? `${failures} of ${checks} checks failed` : `ok, ${checks} checks`); process.exit(failures ? 1 : 0);

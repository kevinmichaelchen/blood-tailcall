// Many clients ask for overlapping things at the same time. Every answer must be the right one,
// also when the upstream fails or a client that others depend on goes away.
//
//   bun tests/sharing.ts SERVER_BINARY [SECONDS]
import http from "node:http";
import net from "node:net";
import { ask, freePort, start } from "./conformance/lib";

const [exe, seconds = "5"] = process.argv.slice(2);
let calls = 0;
const upstream = http.createServer((req, res) => {
  calls++;
  const u = new URL(req.url!, "http://x"), id = u.pathname.split("/").pop()!;
  setTimeout(() => {
    if (id === "13") return req.socket.destroy();
    if (id === "14") return res.writeHead(503).end("{}");
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ id, who: req.headers["x-user"] ?? "none", pad: "p".repeat(Number(id) * 50) }));
  }, Math.random() * 4);
});
await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", () => r()));
const up = `http://127.0.0.1:${(upstream.address() as any).port}`;
const port = await freePort();
const server = await start(exe!, { "c.graphql": `schema @server(port: ${port}, hostname: "127.0.0.1") @upstream(allowedHeaders: ["x-user"]) { query: Query }
type Query { item(id: Int!): Item @http(url: "${up}/i/{{.args.id}}", dedupe: true) }
type Item { id: ID who: String pad: String next: Item @http(url: "${up}/i/{{.value.id}}", dedupe: true) }` }, ["c.graphql"], {}, port);
if (typeof server === "string") { console.log(server); process.exit(1); }

const end = Date.now() + Number(seconds) * 1000;
let asked = 0, wrong = 0;
const bad = (what: string) => { if (wrong++ < 5) console.log("WRONG", what); };
async function client() {
  while (Date.now() < end) {
    const a = Math.floor(Math.random() * 15), b = Math.floor(Math.random() * 15), user = ["ann", "bob", ""][Math.floor(Math.random() * 3)]!;
    const query = `{ x: item(id: ${a}) { id who pad next { who } } y: item(id: ${b}) { id } }`;
    const r = await ask(port, "POST", "/graphql", user ? { "x-user": user } : {}, JSON.stringify({ query }));
    asked++;
    const fails = (n: number) => n === 13 || n === 14, who = user || "none";
    const want = { x: fails(a) ? null : { id: String(a), who, pad: "p".repeat(a * 50), next: { who } }, y: fails(b) ? null : { id: String(b) } };
    if (JSON.stringify(r.body?.data) !== JSON.stringify(want)) bad(`${query} as ${who}: ${JSON.stringify(r.body).slice(0, 300)}`);
    if ((r.body?.errors?.length ?? 0) !== Number(fails(a)) + Number(fails(b))) bad(`errors of ${query}: ${JSON.stringify(r.body?.errors)}`);
  }
}
async function deserter() {
  while (Date.now() < end) {
    const body = JSON.stringify({ query: `{ x: item(id: ${Math.floor(Math.random() * 15)}) { id who pad next { who } } y: item(id: 1) { id } }` });
    const s = net.connect(port, "127.0.0.1"); s.on("error", () => {});
    s.write(`POST /graphql HTTP/1.1\r\nhost: x\r\ncontent-length: ${body.length}\r\n\r\n${body}`);
    await Bun.sleep(Math.random() * 4); s.destroy();
  }
}
await Promise.all([...Array.from({ length: 100 }, client), ...Array.from({ length: 10 }, deserter)]);
console.log(`${wrong ? "FAILED" : "ok"}: ${asked} requests, ${wrong} wrong, ${calls} upstream calls instead of about ${Math.round(asked * 2.8)}`);
if (asked < 1000) { console.log("too few requests to say anything"); wrong++; }
server.stop(); upstream.closeAllConnections(); process.exit(wrong ? 1 : 0);

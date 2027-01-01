// Upstreams behind TLS, HTTP/2, tunnels and gRPC, including ones that misbehave.
//
//   bun tests/secure.ts SERVER_BINARY
import http from "node:http";
import http2 from "node:http2";
import https from "node:https";
import net from "node:net";
import tls from "node:tls";
import { authority, freePort, start, trusted, type Running } from "./conformance/lib";

const exe = process.argv[2]!;
let failures = 0, checks = 0;
const check = (ok: unknown, what: string, detail?: unknown) => { checks++; if (!ok) { failures++; console.log("FAIL", what, detail === undefined ? "" : JSON.stringify(detail).slice(0, 700)); } };
const listen = (s: any) => new Promise<number>((r) => s.listen(0, "127.0.0.1", () => r(s.address().port)));
const big = "x".repeat(3_000_000), mine = authority.of("localhost");

// An upstream with the same answers over each protocol.
let connections = 0, calls: { path: string; body: number; alpn: string }[] = [];
const answer = (path: string, body: number) => JSON.stringify(path.startsWith("/big") ? { id: 1, text: big } : { id: body || Number(path.split("/")[2] ?? 1), text: path });
const one = (req: http.IncomingMessage, res: http.ServerResponse) => {
  let n = 0; req.on("data", (d) => (n += d.length)); req.on("end", () => {
    calls.push({ path: req.url!, body: n, alpn: "h1" });
    if (req.url === "/cut") { res.writeHead(200, { "content-length": 100 }); res.write("{"); req.socket.destroy(); return; }
    const text = answer(req.url!, n); if (req.url!.startsWith("/chunked")) { res.writeHead(200); for (let i = 0; i < text.length; i += 7) res.write(text.slice(i, i + 7)); res.end(); } else res.writeHead(200, { "content-length": text.length }).end(text);
  });
};
const two = (s: http2.ServerHttp2Stream, h: http2.IncomingHttpHeaders) => {
  let n = 0; s.on("error", () => {}); s.on("data", (d) => (n += d.length)); s.on("end", () => {
    const path = h[":path"]!; calls.push({ path, body: n, alpn: "h2" });
    if (path === "/reset") { s.close(http2.constants.NGHTTP2_INTERNAL_ERROR); return; }
    if (path === "/away") { s.respond({ ":status": 200 }); s.end('{"id":1}'); s.session!.close(); return; }
    s.respond({ ":status": 200, "content-type": "application/json" }); s.end(answer(path, n));
  });
};
const secure = https.createServer(mine, one); secure.on("secureConnection", () => connections++);
const secure2 = http2.createSecureServer(mine); secure2.on("stream", two);
const clear2 = http2.createServer(); clear2.on("stream", two);
const wrong = https.createServer(authority.of("other.test"), one), old = tls.createServer({ ...mine, maxVersion: "TLSv1.2" }, () => {});
// Breaks off in the middle of the handshake, answers with nonsense, or says nothing.
const rude = net.createServer((c) => { c.on("error", () => {}); c.once("data", () => c.destroy()); }), noise = net.createServer((c) => { c.on("error", () => {}); c.write("HTTP/1.1 400 Bad Request\r\n\r\n"); }), mute = net.createServer((c) => { c.on("error", () => {}); });
let tunnels: string[] = [];
const proxy = http.createServer(one); proxy.on("connect", (req, c, head) => { tunnels.push(req.url!); if (req.url!.startsWith("deny")) { c.end("HTTP/1.1 403 Forbidden\r\n\r\n"); return; }
  const to = net.connect(Number(req.url!.split(":")[1]), "127.0.0.1", () => { c.write("HTTP/1.1 200 OK\r\n\r\n"); to.write(head); to.pipe(c); c.pipe(to); }); to.on("error", () => c.destroy()); c.on("error", () => to.destroy()); });
const P: Record<string, number> = {};
for (const [k, s] of Object.entries({ secure, secure2, clear2, wrong, old, rude, noise, mute, proxy })) P[k] = await listen(s);

/** In rounds, because the queue of a listening socket is short on some systems. */
const rounds = async (n: number, f: (i: number) => Promise<true | string>) => { const out: (true | string)[] = []; for (let i = 0; i < n; i += 100) out.push(...await Promise.all(Array.from({ length: 100 }, (_, k) => f(i + k)))); return out; };
const field = (name: string, url: string, more = "") => `${name}: R @http(url: "${url}"${more})`;
async function serve(fields: string, upstream = "", env: Record<string, string> = { SSL_CERT_FILE: trusted() }): Promise<Running> {
  const port = await freePort();
  const s = await start(exe, { "c.graphql": `schema @server(port: ${port}, hostname: "127.0.0.1") @upstream(${upstream || "timeout: 10"}) { query: Query }\ntype Query { ${fields} }\ntype R { id: Int text: String }` }, ["c.graphql"], env, port);
  if (typeof s === "string") { console.log(s); process.exit(1); } return s;
}
const ask = async (s: Running, query: string, variables = {}) => { try { return await (await fetch(`http://127.0.0.1:${s.port}/graphql`, { method: "POST", body: JSON.stringify({ query, variables }), signal: AbortSignal.timeout(15000) })).json() as any; } catch (e) { return { thrown: String(e) }; } };
const said = (r: any) => String(r.errors?.[0]?.message);

await Promise.all([
  (async () => {
    const at = `https://localhost:${P.secure}`;
    const s = await serve([`n(id: Int!): R @http(url: "${at}/n/{{.args.id}}")`, field("big", `${at}/big`), field("chunked", `${at}/chunked`), field("cut", `${at}/cut`), `send(t: String!): R @http(url: "${at}/send", method: "POST", body: "{{.args.t}}")`,
      field("wrong", `https://localhost:${P.wrong}/`), field("old", `https://localhost:${P.old}/`), field("rude", `https://localhost:${P.rude}/`), field("noise", `https://localhost:${P.noise}/`), field("mute", `https://localhost:${P.mute}/`), field("none", "https://localhost:1/")].join("\n"), "timeout: 10, connectTimeout: 1");
    check((await ask(s, "{ n(id: 7) { id text } }")).data?.n?.text === "/n/7", "tls: a call");
    for (let i = 0; i < 40; i++) await ask(s, `{ n(id: ${i}) { id } }`);
    check(connections < 20, "tls: connections are used again", connections);
    const many = await rounds(400, (i) => ask(s, `{ n(id: ${i}) { id } }`).then((r) => r.data?.n?.id === i || (r.thrown ?? said(r))));
    check(many.every((x) => x === true), "tls: many at once", [...new Set(many.filter((x) => x !== true).map(String))]);
    check((await ask(s, "{ big { text } }")).data?.big?.text === big, "tls: a big reply");
    check((await ask(s, "{ chunked { text } }")).data?.chunked?.text === "/chunked", "tls: a chunked reply");
    check((await ask(s, "query($t: String!) { send(t: $t) { id } }", { t: "y".repeat(900_000) })).data?.send?.id === 900_000, "tls: a big request");
    check(/closed the connection/.test(said(await ask(s, "{ cut { id } }"))), "tls: a reply that is cut off is an error");
    check(/not trusted/.test(said(await ask(s, "{ wrong { id } }"))), "tls: another host's certificate");
    check(/TLS alert|TLS 1\.3/.test(said(await ask(s, "{ old { id } }"))), "tls: only TLS 1.2");
    for (const f of ["rude", "noise", "none"]) check(said(await ask(s, `{ ${f} { id } }`)).length > 12, `tls: ${f}`);
    const t = performance.now(); check(/in time/.test(said(await ask(s, "{ mute { id } }"))) && performance.now() - t < 2500, "tls: a handshake that hangs ends in time", performance.now() - t);
    check((await ask(s, "{ n(id: 1) { id } }")).data?.n?.id === 1 && !s.ended(), "tls: still works afterwards"); s.stop();
  })(),
  (async () => {
    const s = await serve(field("a", `https://localhost:${P.secure}/a`), "", {});
    check(/not trusted/.test(said(await ask(s, "{ a { id } }"))), "tls: an unknown authority is not trusted"); s.stop();
  })(),
  ...(["secure2", "clear2"] as const).map(async (k) => {
    const at = `${k === "secure2" ? "https" : "http"}://localhost:${P[k]}`;
    const s = await serve([`n(id: Int!): R @http(url: "${at}/n/{{.args.id}}")`, field("big", `${at}/big`), field("reset", `${at}/reset`), field("away", `${at}/away`), `send(t: String!): R @http(url: "${at}/send", method: "POST", body: "{{.args.t}}")`, field("old", `http://localhost:${P.proxy}/`)].join("\n"), "timeout: 10, http2Only: true");
    const many = await rounds(400, (i) => ask(s, `{ n(id: ${i}) { id text } }`).then((r) => r.data?.n?.text === `/n/${i}` || (r.thrown ?? said(r))));
    check(many.every((x) => x === true), `${k}: many at once`, [...new Set(many.filter((x) => x !== true).map(String))]);
    check((await ask(s, "{ big { text } }")).data?.big?.text === big, `${k}: a reply larger than the window`);
    check((await ask(s, "query($t: String!) { send(t: $t) { id } }", { t: "y".repeat(900_000) })).data?.send?.id === 900_000, `${k}: a request larger than the window`);
    const broken = await ask(s, "{ reset { id } }"); check(/gave up/.test(said(broken)), `${k}: a stream that is reset`, broken);
    for (let i = 0; i < 20; i++) { const r = await ask(s, "{ away { id } }"); if (r.data?.away?.id !== 1) { check(false, `${k}: a server that says goodbye after each reply`, r); break; } }
    check(said(await ask(s, "{ old { id } }")).length > 12, `${k}: a server without HTTP/2`);
    check((await ask(s, "{ n(id: 1) { id } }")).data?.n?.id === 1 && !s.ended(), `${k}: still works afterwards`); s.stop();
  }),
  (async () => {
    const s = await serve([field("a", `https://localhost:${P.secure}/a`), field("plain", "http://some.test/plain"), field("deny", "https://deny.test/")].join("\n"), `proxy: {url: "http://127.0.0.1:${P.proxy}"}`);
    const r = await ask(s, "{ a { text } plain { text } }"); check(r.data?.a?.text === "/a" && r.data?.plain?.text === "http://some.test/plain" && tunnels.includes(`localhost:${P.secure}`), "proxy: TLS goes through a tunnel, the rest does not", r);
    check(/tunnel/.test(said(await ask(s, "{ deny { id } }"))), "proxy: a refused tunnel"); s.stop();
  })(),
]);
console.log(failures ? `${failures} of ${checks} checks failed` : `ok, ${checks} checks`); process.exit(failures ? 1 : 0);

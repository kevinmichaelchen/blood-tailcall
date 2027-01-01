// Shared by the conformance scripts: mock upstreams, running a server, comparing answers.
import { execFileSync } from "node:child_process";
import http from "node:http";
import http2 from "node:http2";
import https from "node:https";
import net from "node:net";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export type Mock = { method: string; url: string; headers?: Record<string, string>; body?: unknown; status: number; replyHeaders?: Record<string, string>; reply: string; bytes?: Buffer; delay?: number };
export type Answer = { status: number; body: any; headers?: Record<string, string> };

/** Parameter order carries no meaning, and the two servers write batches in a different order. */
export const normal = (url: string) => {
  const u = new URL(url);
  return u.origin + decodeURIComponent(u.pathname) + "?" + u.search.slice(1).split("&").filter(Boolean).map((p) => decodeURIComponent(p.replace(/=$/, ""))).sort().join("&");
};

/** GraphQL questions to an upstream, without the spaces and commas that mean nothing. We send an ID
 * as a string, as the specification prefers, where Tailcall keeps the number of the query. */
const question = (q: string) => q.replace(/\\"/g, '"').replace(/"(\d+)"/g, "$1").replace(/\s*([{}()\[\]:,])\s*/g, "$1").replace(/,/g, " ").replace(/\s+/g, " ").trim();
const plain = (v: any): any => Array.isArray(v) ? v.map(plain).sort((a, b) => JSON.stringify(a) < JSON.stringify(b) ? -1 : 1)
  : v && typeof v === "object" && typeof v.query === "string" ? { ...v, query: question(v.query) } : v;
const parsed = (v: unknown) => { if (typeof v !== "string") return v; try { return JSON.parse(v); } catch { return v; } };
const same = (a: unknown, b: unknown) => JSON.stringify(sorted(a)) === JSON.stringify(sorted(b));
const isQuery = (v: any) => typeof (Array.isArray(v) ? v[0] : v)?.query === "string";
export function sorted(v: any): any {
  if (Array.isArray(v)) return v.map(sorted);
  if (v && typeof v === "object") return Object.fromEntries(Object.keys(v).sort().map((k) => [k, sorted(v[k])]));
  return v;
}

/** The bytes of a mock body like `\0\0\0\0t\n#\x08Note 1`, which is how the cases write gRPC messages. */
export const unescape = (s: string) => Buffer.concat([...s.matchAll(/\\x([0-9a-fA-F]{2})|\\([0nrt"\\'])|([^\\]+|\\)/g)].map((m) => m[1] ? Buffer.from(m[1], "hex") : m[2] ? Buffer.from(({ 0: "\0", n: "\n", r: "\r", t: "\t" } as any)[m[2]] ?? m[2]) : Buffer.from(m[3]!)));

/** One certificate authority for the whole run, and a certificate for each host that is asked for. */
export const authority = (() => {
  let dir = ""; const made = new Map<string, { key: string; cert: string }>();
  const ssl = (...a: string[]) => execFileSync("openssl", a, { stdio: "pipe" });
  const ready = () => {
    if (dir) return; dir = mkdtempSync(join(tmpdir(), "conf-ca-")); process.on("exit", () => rmSync(dir, { recursive: true, force: true }));
    ssl("req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes", "-days", "2", "-subj", "/CN=Test CA", "-addext", "basicConstraints=critical,CA:TRUE", "-addext", "keyUsage=critical,keyCertSign", "-keyout", join(dir, "ca.key"), "-out", join(dir, "ca.pem"));
  };
  return {
    file: () => { ready(); return join(dir, "ca.pem"); },
    of(host: string) {
      ready(); const have = made.get(host); if (have) return have;
      const at = (n: string) => join(dir, `${made.size}.${n}`);
      writeFileSync(at("ext"), `subjectAltName=${/^[\d.]+$/.test(host) ? "IP" : "DNS"}:${host}\nbasicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature\nextendedKeyUsage=serverAuth\n`);
      ssl("req", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes", "-subj", `/CN=${host.slice(0, 60)}`, "-keyout", at("key"), "-out", at("csr"));
      ssl("x509", "-req", "-in", at("csr"), "-CA", join(dir, "ca.pem"), "-CAkey", join(dir, "ca.key"), "-CAcreateserial", "-days", "2", "-extfile", at("ext"), "-out", at("pem"));
      const pair = { key: readFileSync(at("key"), "utf8"), cert: readFileSync(at("pem"), "utf8") }; made.set(host, pair); return pair;
    },
  };
})();
export const trusted = () => authority.file();

/** Upstreams that answer from a list instead of passing requests on. One port takes plain HTTP as a
 * proxy, tunnels, TLS, and HTTP/2 with or without TLS. The servers behind it listen on ports of their own. */
export async function mockServer(mocks: Mock[], log: string[], alias = "") {
  const find = async (method: string, url: string, headers: Record<string, any>, bytes: Buffer) => {
    const rpc = String(headers["content-type"]).startsWith("application/grpc"), body = bytes.toString("utf8");
    if (alias) url = url.replace(`//127.0.0.1:${port}/`, `//${alias}/`);
    log.push(`${method} ${url}${bytes.length ? " " + (rpc ? JSON.stringify(bytes.toString("latin1")) : body) : ""}`);
    let json: unknown;
    try { json = JSON.parse(body); } catch { json = body; }
    const hit = mocks.find((m) => m.method === method && normal(m.url) === normal(url)
      && Object.entries(m.headers ?? {}).every(([k, v]) => k.toLowerCase() === "content-type" || k === "test" || headers[k.toLowerCase()] === String(v))
      && (m.body === undefined || same(m.body, json) || (isQuery(json) && same(plain(parsed(m.body)), plain(json))) || String(m.body) === body || (rpc && unescape(String(m.body)).equals(bytes))));
    if (!hit) log.push("  (no mock)");
    if (hit?.delay) await new Promise((r) => setTimeout(r, hit.delay));
    return hit;
  };
  const one = (tls: boolean) => (req: any, res: any) => {
    const parts: Buffer[] = [];
    req.on("data", (d: Buffer) => parts.push(d));
    req.on("end", async () => {
      const hit = await find(req.method!, req.url!.startsWith("http") ? req.url! : `${tls ? "https" : "http"}://${req.headers.host}${req.url}`, req.headers, Buffer.concat(parts));
      if (!hit) { res.writeHead(500).end(); return; }
      res.writeHead(hit.status, { "content-type": "application/json", ...hit.replyHeaders, "content-length": Buffer.byteLength(hit.reply) }).end(hit.status === 204 ? undefined : hit.reply);
    });
  };
  const two = (tls: boolean) => (stream: any, headers: any) => {
    const parts: Buffer[] = [];
    stream.on("error", () => {});
    stream.on("data", (d: Buffer) => parts.push(d));
    stream.on("end", async () => {
      const hit = await find(headers[":method"], `${tls ? "https" : "http"}://${headers[":authority"]}${headers[":path"]}`, headers, Buffer.concat(parts));
      const rpc = String(headers["content-type"]).startsWith("application/grpc");
      if (!hit) { stream.respond({ ":status": 500 }, { endStream: true }); return; }
      const given = Object.fromEntries(Object.entries(hit.replyHeaders ?? {}).map(([k, v]) => [k.toLowerCase(), String(v)]));
      stream.respond({ ":status": hit.status, "content-type": rpc ? "application/grpc" : "application/json", ...given }, { waitForTrailers: rpc });
      if (rpc) stream.on("wantTrailers", () => stream.sendTrailers({ "grpc-status": given["grpc-status"] ?? "0" }));
      stream.end(hit.bytes ?? (rpc ? unescape(hit.reply) : hit.reply));
    });
  };
  const hosts = [...new Set(mocks.filter((m) => m.url.startsWith("https:")).map((m) => new URL(m.url).hostname))];
  const listening = async (s: any) => { await new Promise<void>((r) => s.listen(0, "127.0.0.1", () => r())); return s.address().port as number; };
  const behind: any[] = [], ports: Record<string, number> = {};
  const add = async (name: string, s: any) => { behind.push(s); ports[name] = await listening(s); };
  await add("h1", http.createServer(one(false)));
  const h2 = http2.createServer(); h2.on("stream", two(false)); await add("h2", h2);
  for (const h of hosts) {
    await add(`s1 ${h}`, https.createServer(authority.of(h), one(true)));
    const s2 = http2.createSecureServer(authority.of(h)); s2.on("stream", two(true)); await add(`s2 ${h}`, s2);
  }
  const open = new Set<net.Socket>();
  const front = net.createServer((c) => {
    let host = ""; open.add(c); c.on("error", () => {}); c.on("close", () => open.delete(c));
    const look = (d: Buffer) => {
      if (d.subarray(0, 8).toString("latin1") === "CONNECT ") { host = d.toString("latin1").split(" ")[1]!.replace(/:\d+$/, ""); c.once("data", look); c.write("HTTP/1.1 200 OK\r\n\r\n"); return; }
      const text = d.toString("latin1");
      const port = d[0] === 0x16 ? ports[`${text.includes("\x02h2") ? "s2" : "s1"} ${host}`] : text.startsWith("PRI ") ? ports.h2 : ports.h1;
      if (!port) { c.destroy(); return; }
      c.pause();
      const to = net.connect(port, "127.0.0.1", () => { to.write(d); c.pipe(to); to.pipe(c); c.resume(); });
      open.add(to); to.on("error", () => c.destroy()); c.on("error", () => to.destroy()); to.on("close", () => { open.delete(to); c.destroy(); }); c.on("close", () => to.destroy());
    };
    c.once("data", look);
  });
  const port = await listening(front);
  return { port, close: () => { front.close(); for (const s of open) s.destroy(); for (const s of behind) { s.closeAllConnections?.(); s.close(); } } };
}

let nextPort = 21000 + Math.floor(Math.random() * 2000);
export const freePort = async () => {
  while (true) {
    const port = nextPort++;
    const ok = await new Promise((r) => { const s = http.createServer(); s.once("error", () => r(false)); s.listen(port, "127.0.0.1", () => s.close(() => r(true))); });
    if (ok) return port;
  }
};

export type Running = { port: number; stop: () => void; log: () => Promise<string>; ended: () => boolean };

/** Starts a server on a configuration, or gives what it printed if it refuses. */
export async function start(exe: string, files: Record<string, string>, main: string[], env: Record<string, string>, port: number): Promise<Running | string> {
  const dir = mkdtempSync(join(tmpdir(), "conf-"));
  for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
  const p = Bun.spawn([exe, "start", ...main], { cwd: dir, env: { ...process.env, ...env, TAILCALL_TRACKER: "false", NO_COLOR: "1" }, stdout: Bun.file(join(dir, "out.log")), stderr: Bun.file(join(dir, "err.log")) });
  const log = async () => (await Bun.file(join(dir, "out.log")).text()) + (await Bun.file(join(dir, "err.log")).text());
  for (let i = 0; i < 200; i++) {
    if (p.exitCode !== null) { const text = await log(); rmSync(dir, { recursive: true, force: true }); return text || "ended"; }
    try { await fetch(`http://127.0.0.1:${port}/status`, { signal: AbortSignal.timeout(1000) }); return { port, stop: () => { p.kill(9); rmSync(dir, { recursive: true, force: true }); }, log, ended: () => p.exitCode !== null || p.signalCode !== null }; } catch { await Bun.sleep(25); }
  }
  p.kill(9);
  return "did not start";
}

export async function ask(port: number, method: string, path: string, headers: Record<string, string>, body?: string): Promise<Answer> {
  try {
    const r = await fetch(`http://127.0.0.1:${port}${path}`, { method, headers: { "content-type": "application/json", ...headers }, body, signal: AbortSignal.timeout(8000) });
    const text = await r.text();
    const got = { ...Object.fromEntries(r.headers), ...(r.headers.getSetCookie().length ? { "set-cookie": r.headers.getSetCookie().join(", ") } : {}) };
    try { return { status: r.status, body: JSON.parse(text), headers: got }; } catch { return { status: r.status, body: text, headers: got }; }
  } catch (e) { return { status: 0, body: String(e) }; }
}

/** The headers that a configuration can ask for. */
export const told = (a?: Answer) => Object.entries(a?.headers ?? {}).filter(([k, v]) => /^(cache-control|set-cookie|vary|access-control-.*|x-.*)$/i.test(k) && v).map(([k, v]) => `${k.toLowerCase()}: ${v.split(/[,;]\s*/).join(", ").toLowerCase()}`).sort().join(" | ");

/** The parts of an answer that a client acts on: the data, and where the errors are. */
export const gist = (a: Answer) => {
  const errors = a.body?.errors;
  return JSON.stringify(sorted({ data: a.body?.data ?? null, errors: Array.isArray(errors) && errors.length > 0 }));
};

export async function pool<T, R>(items: T[], width: number, f: (x: T) => Promise<R>): Promise<R[]> {
  const out: R[] = []; let next = 0;
  await Promise.all(Array.from({ length: width }, async () => { while (next < items.length) { const i = next++; out[i] = await f(items[i]!); } }));
  return out;
}

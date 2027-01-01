// Shared by the conformance scripts: mock upstreams, running a server, comparing answers.
import http from "node:http";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export type Mock = { method: string; url: string; headers?: Record<string, string>; body?: unknown; status: number; replyHeaders?: Record<string, string>; reply: string; delay?: number };
export type Answer = { status: number; body: any };

/** Parameter order carries no meaning, and the two servers write batches in a different order. */
export const normal = (url: string) => {
  const u = new URL(url);
  return u.origin + decodeURIComponent(u.pathname) + "?" + u.search.slice(1).split("&").filter(Boolean).map((p) => decodeURIComponent(p.replace(/=$/, ""))).sort().join("&");
};

const same = (a: unknown, b: unknown) => JSON.stringify(sorted(a)) === JSON.stringify(sorted(b));
export function sorted(v: any): any {
  if (Array.isArray(v)) return v.map(sorted);
  if (v && typeof v === "object") return Object.fromEntries(Object.keys(v).sort().map((k) => [k, sorted(v[k])]));
  return v;
}

/** An HTTP proxy that answers from a list instead of passing requests on. */
export async function mockServer(mocks: Mock[], log: string[]) {
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", async () => {
      const url = req.url!.startsWith("http") ? req.url! : `http://${req.headers.host}${req.url}`;
      log.push(`${req.method} ${url}${body && " " + body}`);
      let json: unknown;
      try { json = JSON.parse(body); } catch { json = body; }
      const hit = mocks.find((m) => m.method === req.method && normal(m.url) === normal(url)
        && Object.entries(m.headers ?? {}).every(([k, v]) => k.toLowerCase() === "content-type" || req.headers[k.toLowerCase()] === String(v))
        && (m.body === undefined || same(m.body, json) || String(m.body) === body));
      if (!hit) { log.push("  (no mock)"); res.writeHead(500).end(); return; }
      if (hit.delay) await new Promise((r) => setTimeout(r, hit.delay));
      res.writeHead(hit.status, { "content-type": "application/json", ...hit.replyHeaders, "content-length": Buffer.byteLength(hit.reply) }).end(hit.status === 204 ? undefined : hit.reply);
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  return { port: (server.address() as any).port as number, close: () => { server.closeAllConnections?.(); server.close(); } };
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
    try { return { status: r.status, body: JSON.parse(text) }; } catch { return { status: r.status, body: text }; }
  } catch (e) { return { status: 0, body: String(e) }; }
}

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

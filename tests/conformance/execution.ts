// Runs the execution tests of Tailcall's source tree against this server and a Tailcall binary.
//
//   bun tests/conformance/execution.ts OURS TAILCALL TAILCALL_SOURCE [-v] [NAME...]
//
// The cases are read from TAILCALL_SOURCE/tests/execution and are not copied here. They are
// (c) Tailcall Inc., Apache-2.0. Each case starts both servers with its configuration and a mock
// upstream that acts as an HTTP proxy, so the addresses in the configuration stay as they are.
import { readdirSync, readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { type Answer, type Mock, ask, freePort, gist, mockServer, pool, sorted, start, told, trusted } from "./lib";

const args = process.argv.slice(2); const verbose = args.includes("-v");
const [ours, tailcall, source, ...only] = args.filter((a) => a !== "-v");
/** FORMAT=yml or FORMAT=json gives both servers the settings of a case in such a file. */
const format = process.env.FORMAT;
const dir = join(source!, "tests/execution"), snaps = join(source!, "tests/core/snapshots");

const literal = (v: any, key = ""): string =>
  Array.isArray(v) ? `[${v.map((x) => literal(x)).join(", ")}]`
    : v && typeof v === "object" ? `{${Object.entries(v).map(([k, x]) => `${k}: ${literal(x, k)}`).join(", ")}}`
    : typeof v === "string" && !["version", "script"].includes(key) ? JSON.stringify(v) : String(v);
const directive = (name: string, o: any) => `@${name}(${Object.entries(o).filter(([, v]) => v !== null).map(([k, v]) => `${k}: ${literal(v, k)}`).join(", ")})`;

function parse(text: string) {
  const blocks: { lang: string; tag: string; name: string; text: string }[] = [];
  for (const m of text.matchAll(/^```(\w+) @(\w+)(?::(\S+))?[^\n]*\n([\s\S]*?)^```/gm)) blocks.push({ lang: m[1]!, tag: m[2]!, name: m[3] ?? "", text: m[4]! });
  return { blocks, front: /^---\n([\s\S]*?)\n---/.exec(text)?.[1] ?? "" };
}

/** Puts server and upstream settings, as the tests keep them in YAML, into the schema itself. */
function configure(sdl: string, config: any, port: number, proxy: number) {
  const server = { ...(config?.server ?? {}), port, hostname: "127.0.0.1" }; delete server.version;
  const upstream = { ...(config?.upstream ?? {}), proxy: { url: `http://127.0.0.1:${proxy}` } };
  const has = (n: string) => new RegExp(`@${n}\\b`).test(sdl);
  const merge = (n: string, o: any) => { sdl = sdl.replace(new RegExp(`@${n}\\b(\\s*\\(([\\s\\S]*?)\\)(?=\\s*(@|\\{)))?`), (_, __, inner = "") => {
    let rest = String(inner); for (const k of Object.keys(o)) rest = rest.replace(new RegExp(`\\b${k}:\\s*("[^"]*"|\\{[^}]*\\}|[^\\s,)]+),?`), "");
    return `@${n}(${Object.entries(o).filter(([, v]) => v !== null).map(([k, v]) => `${k}: ${literal(v, k)}`).join(", ")} ${rest})`; }); };
  if (has("server")) merge("server", server); if (has("upstream")) merge("upstream", upstream);
  const extra = [has("server") ? "" : directive("server", server), has("upstream") ? "" : directive("upstream", upstream)].filter(Boolean).join(" ");
  const others = Object.entries(config ?? {}).filter(([k]) => k !== "server" && k !== "upstream").flatMap(([k, v]) => k === "links" ? (v as any[]).map((l) => `@link(${Object.entries(l).map(([a, b]) => `${a}: ${a === "type" ? b : literal(b, a)}`).join(", ")})`) : [directive(k, v)]).join(" ");
  if (!/(^|\n)\s*schema\b/.test(sdl)) return `schema ${extra} ${others} { query: Query ${/\btype Mutation\b/.test(sdl) ? "mutation: Mutation" : ""} }\n${sdl}`;
  return sdl.replace(/((?:^|\n)\s*schema\b)/, `$1 ${extra} ${others}`);
}

/** Names the deliberate differences in docs/differences.md. What is left needs a look. */
function explain(mine: Answer, theirs?: Answer, want?: Answer): string {
  const loose = (v: any): any => Array.isArray(v) ? v.map(loose) : v && typeof v === "object" ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, loose(v[k])])) : v === null ? null : String(v);
  const data = (a?: Answer) => JSON.stringify(loose(a?.body?.data ?? null));
  const others = [theirs, want].filter((x): x is Answer => !!x), failed = (a: Answer) => a.body?.errors?.length > 0;
  if (others.some((o) => data(o) === data(mine) && failed(o) === failed(mine))) return "differs in scalar kinds only (we coerce as the specification asks)";
  if (mine.body?.data === undefined && failed(mine)) return "we refuse the request as invalid";
  if (failed(mine) && others.some((o) => failed(o) && (o.body?.data ?? null) === null)) return "both report an error, and we keep the other fields";
  if (/invalid value for scalar/.test(JSON.stringify([theirs?.body, want?.body]))) return "contents of a predefined scalar are not checked";
  const unordered = (v: any): any => Array.isArray(v) ? v.map((x) => JSON.stringify(unordered(x))).sort() : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, unordered(x)])) : v;
  if (/"__(type|schema)"/.test(JSON.stringify(mine.body)) && others.some((o) => JSON.stringify(unordered(loose(o.body?.data))) === JSON.stringify(unordered(loose(mine.body?.data))))) return "introspection lists in another order";
  return "DIFFERENT";
}

type Row = { name: string; kind: string; detail: string };

async function run(file: string): Promise<Row[]> {
  const name = file.replace(/\.md$/, "");
  const { blocks, front } = parse(readFileSync(join(dir, file), "utf8"));
  const yaml = (tag: string) => { const b = blocks.find((x) => x.tag === tag); return b && (Bun as any).YAML.parse(b.text); };
  if (/skip: true/.test(front)) return [{ name, kind: "skipped by Tailcall", detail: "" }];
  const schemas = blocks.filter((b) => b.tag === "schema");
  const fails = /error: true/.test(front);
  const tests = yaml("test") as any[] | undefined;
  if (!tests && !fails) return [{ name, kind: "no request in the case", detail: "" }];
  const mocks: Mock[] = (yaml("mock") ?? []).map((m: any) => {
    const r = m.response ?? {};
    const reply = r.textBody !== undefined ? String(r.textBody) : r.body === undefined ? "" : typeof r.body === "string" ? JSON.stringify(r.body) : JSON.stringify(r.body);
    return { method: m.request.method ?? "GET", url: m.request.url, headers: m.request.headers, body: m.request.body ?? m.request.textBody, status: r.status ?? 200, replyHeaders: r.headers, reply, delay: m.delay, bytes: r.fileBody ? readFileSync(join(source!, "tailcall-fixtures/fixtures", r.fileBody)) : undefined };
  });
  const env = Object.fromEntries(Object.entries(yaml("env") ?? {}).map(([k, v]) => [k, String(v)]));
  const logs: string[][] = [[], []], servers: any[] = [], ms: any[] = [];
  try {
    const config = yaml("config");
    // The services of a linked server are asked for before any proxy is known, so the link goes to the mock itself.
    const asked = (config?.links ?? []).find((l: any) => l.type === "Grpc")?.src;
    for (const [i, exe] of [ours!, tailcall!].entries()) {
      const mock = await mockServer(mocks, logs[i]!, asked && new URL(asked).host); ms.push(mock);
      const mine = asked ? { ...config, links: config.links.map((l: any) => l.src === asked ? { ...l, src: `http://127.0.0.1:${mock.port}` } : l) } : config;
      const port = await freePort();
      const files: Record<string, string> = {};
      for (const b of blocks) if (b.tag === "file") files[b.name] = b.text;
      schemas.forEach((b, k) => { files[`main${k}.graphql`] = k === 0 ? configure(b.text, format ? undefined : mine, port, mock.port) : b.text; });
      const names = schemas.map((_, k) => `main${k}.graphql`);
      if (format && mine) {
        const all = { ...mine, server: { ...mine.server, port, hostname: "127.0.0.1" }, upstream: { ...mine.upstream, proxy: { url: `http://127.0.0.1:${mock.port}` } } }; delete all.server.version;
        files[`config.${format}`] = format === "json" ? JSON.stringify(all) : (Bun as any).YAML.stringify(all, null, 2);
        names.unshift(`config.${format}`);
      }
      servers.push(await start(exe, files, names, i === 0 && mocks.some((m) => m.url.startsWith("https:")) ? { ...env, SSL_CERT_FILE: trusted() } : env, port));
    }
    const [a, b] = servers;
    const why = (s: string) => s.split("\n").filter((l) => l.includes("•") || l.includes("ERROR")).slice(0, 4).map((l) => l.trim()).join(" | ");
    if (fails) return [{ name, kind: typeof a === "string" ? "invalid config, refused" : typeof b === "string" ? "INVALID CONFIG ACCEPTED" : "invalid only for the newer Tailcall", detail: typeof a === "string" ? why(a) : typeof b === "string" ? why(b) : "" }];
    if (typeof a === "string") {
      const text = why(a);
      return [{ name, kind: /not supported|unknown (option|directive)/.test(a) ? "feature not supported" : typeof b === "string" ? "refused by both" : "REFUSED", detail: text }];
    }
    const rows: Row[] = [];
    for (const [i, t] of tests!.entries()) {
      const u = new URL(t.url); const headers = Object.fromEntries(Object.entries(t.headers ?? {}).map(([k, v]) => [k, String(v)]));
      const body = t.body === undefined ? undefined : typeof t.body === "string" ? t.body : JSON.stringify(t.body);
      const send = (p: number) => ask(p, t.method ?? "GET", u.pathname + u.search, headers, body);
      const mine = await send(a.port);
      const theirs: Answer | undefined = typeof b === "string" ? undefined : await send(b.port);
      const snap = join(snaps, `${file}_${i}.snap`);
      const want: Answer | undefined = existsSync(snap) ? JSON.parse(readFileSync(snap, "utf8").split(/^---$/m).slice(2).join("---")) : undefined;
      const g = gist(mine), inBinary = theirs && gist(theirs) === g, inSnap = want && gist(want) === g;
      const others = told(mine) === told(want ?? theirs) || (theirs && told(mine) === told(theirs)) ? "" : `\n    headers ours ${told(mine)}\n    test ${told(want)}\n    1.6.14 ${told(theirs)}`;
      if (others && (inBinary || inSnap)) { rows.push({ name: `${name} #${i}`, kind: "OTHER HEADERS", detail: others }); continue; }
      const kind = inBinary && (inSnap || !want) ? "same" : inSnap ? "same as the test, unlike 1.6.14" : inBinary ? "same as 1.6.14, unlike the test" : explain(mine, theirs, want);
      rows.push({ name: `${name} #${i}`, kind, detail: kind === "same" ? "" : `\n    query  ${JSON.stringify(t.body)?.slice(0, 200)}\n    ours   ${JSON.stringify(mine.body)?.slice(0, 400)}\n    1.6.14 ${theirs ? JSON.stringify(theirs.body)?.slice(0, 400) : why(b)}\n    test   ${JSON.stringify(sorted(want?.body ?? null)).slice(0, 400)}\n    calls  ${logs[0]!.join(" ; ").slice(0, 300)}\n    theirs ${logs[1]!.join(" ; ").slice(0, 300)}` });
    }
    return rows;
  } finally { servers.forEach((s) => typeof s !== "string" && s?.stop()); ms.forEach((m) => m.close()); }
}

const files = readdirSync(dir).filter((f) => f.endsWith(".md") && (!only.length || only.some((o) => f.startsWith(o))));
const rows = (await pool(files, 8, (f) => run(f).catch((e) => [{ name: f, kind: "RUNNER FAILED", detail: String(e) }]))).flat();
const groups = Map.groupBy(rows, (r) => r.kind);
for (const [k, list] of [...groups].sort((a, b) => b[1].length - a[1].length)) console.log(`${String(list.length).padStart(4)}  ${k}`);
for (const [k, list] of groups) if (verbose || k === k.toUpperCase() || k.includes("unlike")) { console.log(`\n== ${k}`); for (const r of list) console.log(`  ${r.name} ${r.detail}`); }
process.exit(0);

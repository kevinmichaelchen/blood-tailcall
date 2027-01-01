// Asks two servers the same things, with one configuration and one mock upstream for both.
//
//   bun tests/conformance/config.ts OURS TAILCALL CONFIG_DIRECTORY
//
// Written for the configuration of temporal-saga-grpc (organisations, profiles, licenses and a
// workflow). Only the port is changed; upstream addresses are reached through a mock proxy.
import http from "node:http";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { ask, freePort, gist, sorted, start } from "./lib";

const [ours, tailcall, dir] = process.argv.slice(2);
const calls: string[] = [];
const upstream = http.createServer((req, res) => {
  let body = ""; req.on("data", (d) => (body += d)); req.on("end", () => {
    const u = new URL(req.url!, `http://${req.headers.host}`), id = decodeURIComponent(u.pathname.split("/").pop()!);
    calls.push(`${req.method} ${u.host}${u.pathname} ${body && JSON.stringify(sorted(JSON.parse(body)))}`);
    const reply = (status: number, v: unknown) => res.writeHead(status, { "content-type": "application/json" }).end(typeof v === "string" ? v : JSON.stringify(v));
    if (id === "missing") return reply(404, { code: 5, message: "not found" });
    if (id === "broken") return reply(200, "{\"org\": {");
    if (id === "empty") return reply(200, {});
    const given = body ? JSON.parse(body) : {};
    if (u.port === "9090") return reply(200, { org: { id, name: given.name ?? "Ünïcode \"Org\"" } });
    if (u.port === "9091") return reply(200, { profile: { id, fullName: given.fullName ?? "Ada L", orgId: given.orgId ?? "o1" } });
    if (u.port === "9092") return reply(200, { license: { id, start: given.start ?? "2024-01-01", end: given.end ?? "2025-01-01", userId: given.userId ?? "u1" } });
    reply(200, { workflowId: given.workflowOptions?.workflowId ?? "generated", orgId: "o1", profileId: "p1", licenseId: "l1" });
  });
});
await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", () => r()));
const proxy = (upstream.address() as any).port;

const names = readdirSync(dir!).filter((f) => f.endsWith(".graphql"));
async function serve(exe: string) {
  const port = await freePort();
  const files = Object.fromEntries(names.map((n) => [n, readFileSync(join(dir!, n), "utf8").replace("port: 8000", `port: ${port}`).replace("@upstream(", `@upstream(proxy: {url: "http://127.0.0.1:${proxy}"}, `)]));
  // As one file: 1.6.14 takes the port only from the first of several files.
  const s = await start(exe, { "all.graphql": Object.values(files).join("\n") }, ["all.graphql"], {}, port);
  if (typeof s === "string") { console.log(`${exe} did not start:\n${s}`); process.exit(1); }
  return s;
}
const a = await serve(ours!), b = await serve(tailcall!);

const q = (query: string, variables?: unknown) => JSON.stringify({ query, variables });
const onboard = "mutation($i: CreateOnboardingWorkflowInput!) { createOnboardingWorkflow(input: $i) { workflowId orgId profileId licenseId } }";
const cases: [string, string][] = [
  ["org", q('{ org(id: "o1") { org { id name } } }')],
  ["three services", q('{ org(id: "a") { org { name } } profile(id: "b") { profile { id fullName orgId } } license(id: "c") { license { id start end userId } } }')],
  ["aliases and fragments", q('query Q($id: ID!) { a: org(id: $id) { ...O } b: org(id: "z") { ...O } } fragment O on GetOrgResponse { org { i: id n: name __typename } }', { id: "x" })],
  ["same call twice", q('{ a: org(id: "s") { org { id } } b: org(id: "s") { org { name } } }')],
  ["number as ID", q("{ org(id: 7) { org { id } } }")],
  ["ID with a space", q('{ org(id: "a b") { org { id } } }')],
  ["ID with a slash", q('{ org(id: "a/../b") { org { id } } }')],
  ["@include", q('query($y: Boolean!) { org(id: "1") { org { id name @include(if: $y) } } }', { y: false })],
  ["create org", q('mutation { createOrg(input: {id: "n1", name: "New"}) { org { id name } } }')],
  ["create profile", q("mutation($i: CreateProfileInput!) { createProfile(input: $i) { profile { id fullName orgId } } }", { i: { id: "p", fullName: "Zoë \"Z\"", orgId: "o" } })],
  ["create license", q('mutation { createLicense(input: {id: "l", start: "s", end: "e", userId: "u"}) { license { id start end userId } } }')],
  ["onboarding", q(onboard, { i: { license: { start: "a", end: "b" }, org: { name: "O" }, profile: { fullName: "P" } } })],
  ["onboarding with options", q(onboard, { i: { workflowOptions: { workflowId: "w9" }, license: { start: "a", end: "b" }, org: { name: "O" }, profile: { fullName: "P" } } })],
  ["two mutations", q('mutation { a: createOrg(input: {id: "1", name: "A"}) { org { name } } b: createOrg(input: {id: "2", name: "B"}) { org { name } } }')],
  ["upstream 404", q('{ org(id: "missing") { org { id } } }')],
  ["upstream sends broken JSON", q('{ org(id: "broken") { org { id } } }')],
  ["upstream omits a required field", q('{ org(id: "empty") { org { id } } }')],
  ["missing argument", q("{ org { org { id } } }")],
  ["unknown field", q('{ org(id: "1") { org { nope } } }')],
  ["missing input field", q('mutation { createOrg(input: {id: "1"}) { org { id } } }')],
  ["missing variable", q("query($id: ID!) { org(id: $id) { org { id } } }")],
  ["introspection", q("{ __schema { queryType { name } mutationType { name } } __type(name: \"Org\") { kind name fields { name type { kind ofType { name } } } } }")],
];
let same = 0;
for (const [name, body] of cases) {
  calls.length = 0; const x = await ask(a.port, "POST", "/graphql", {}, body); const mine = calls.splice(0).sort();
  const y = await ask(b.port, "POST", "/graphql", {}, body); const theirs = calls.splice(0).sort();
  const answers = gist(x) === gist(y), requests = JSON.stringify(mine) === JSON.stringify(theirs);
  if (answers && requests) { same++; console.log(`same  ${name}`); continue; }
  console.log(`DIFF  ${name}\n  ours      ${x.status} ${JSON.stringify(x.body).slice(0, 300)}\n  tailcall  ${y.status} ${JSON.stringify(y.body).slice(0, 300)}${requests ? "" : `\n  our calls      ${mine.join(" ; ")}\n  tailcall calls ${theirs.join(" ; ")}`}`);
}
console.log(`${same} of ${cases.length} the same`);
a.stop(); b.stop(); process.exit(0);

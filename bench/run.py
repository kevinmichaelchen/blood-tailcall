#!/usr/bin/env python3
"""Measures this server and Tailcall with the same upstream, load and machine.

TAILCALL can also be another build of this server, to compare the two.

usage: bench/run.py OURS TAILCALL OHA [--rounds 5] [--seconds 1] [--only NAME] [--telemetry] [--out FILE]

Both servers run the whole time, and take turns under load, so that heat and other
programs disturb both alike. Only one is under load at any moment.
"""
import argparse, json, os, re, statistics, subprocess, sys, tempfile, time, urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
N1 = "{posts{id,userId,title,user{id,name,email}}}"
# Name, configuration, connections, request queries. More than one query: each request picks one.
CASES = [
    ("N+1", "dedupe", 100, [N1]),
    ("N+1, 300 different queries", "dedupe", 100, ["{posts{id,userId,title,u%d:user{id,name,email}}}" % i for i in range(300)]),
    ("N+1, batched", "batch", 100, [N1]),
    ("N+1, no dedupe, 1 connection", "plain", 1, [N1]),
    ("posts", "dedupe", 100, ["{posts{title}}"]),
    ("greet (no upstream)", "dedupe", 100, ["{greet}"]),
]

def configs(text):
    """The configuration of the Tailcall benchmark as it is, without dedupe, and with batching."""
    plain = text.replace(", dedupe: true", "")
    one = 'url: "http://jsonplaceholder.typicode.com/users/{{value.userId}}"'
    many = 'url: "http://jsonplaceholder.typicode.com/users", query: [{key: "id", value: "{{.value.userId}}"}], batchKey: ["id"]'
    assert plain != text and one in plain
    return {"dedupe": text, "plain": plain, "batch": plain.replace(one, many).replace("@upstream(", "@upstream(batch: {delay: 1, maxSize: 100}, ")}

def post(port, query):
    r = urllib.request.Request(f"http://127.0.0.1:{port}/graphql", json.dumps({"query": query}).encode(), {"content-type": "application/json"})
    return json.load(urllib.request.urlopen(r, timeout=10))

def rss_mb(pid):
    return int(subprocess.check_output(["ps", "-o", "rss=", "-p", str(pid)])) / 1024

def cpu_s(pid):
    parts = re.split("[-:]", subprocess.check_output(["ps", "-o", "time=", "-p", str(pid)], text=True).strip())
    total = 0.0
    for p in parts: total = total * 60 + float(p)
    return total

def main():
    p = argparse.ArgumentParser()
    p.add_argument("ours"); p.add_argument("tailcall"); p.add_argument("oha")
    p.add_argument("--rounds", type=int, default=5); p.add_argument("--seconds", type=float, default=1)
    p.add_argument("--telemetry", action="store_true", help="export spans from OURS, to the mock"); p.add_argument("--only", default=""); p.add_argument("--out")
    a = p.parse_args()
    texts = configs(open(f"{HERE}/graphql-benchmarks.graphql").read())
    procs, tmp, result = [], tempfile.mkdtemp(), {}

    def load(port, body, connections, seconds):
        out = subprocess.check_output([a.oha, "--no-tui", "--output-format", "json", "-z", f"{int(seconds * 1000)}ms", "-w", "-c", str(connections), "-m", "POST",
            "-H", "content-type: application/json", "-Z", body, f"http://127.0.0.1:{port}/graphql"], timeout=60)
        return json.loads(out)

    try:
        procs.append(subprocess.Popen([f"{HERE}/mock/mock", "127.0.0.1:3000"]))
        for _ in range(100):
            try: urllib.request.urlopen("http://127.0.0.1:3000/posts", timeout=5).read(); break
            except OSError: time.sleep(0.1)
        hits = lambda: int(urllib.request.urlopen("http://127.0.0.1:3000/hits", timeout=5).read())
        for kind in texts:
            cases = [c for c in CASES if c[1] == kind and a.only in c[0]]
            if not cases: continue
            servers = {}
            for name, port, exe in [("blood", 8311, a.ours), ("tailcall", 8312, a.tailcall)]:
                path = f"{tmp}/{name}-{kind}.graphql"
                text = texts[kind].replace("port: 8000", f"port: {port}")
                if a.telemetry and name == "blood": text = text.replace("@server(", '@telemetry(export: {otlp: {url: "http://127.0.0.1:3000"}}) @server(')
                open(path, "w").write(text)
                log = open(f"{tmp}/{name}.log", "w")
                proc = subprocess.Popen([exe, "start", path], stdout=log, stderr=log, env={**os.environ, "TAILCALL_TRACKER": "false", "LOG_LEVEL": "error"})
                procs.append(proc); servers[name] = (port, proc.pid)
            for port, _ in servers.values():
                for _ in range(100):
                    try: post(port, "{greet}"); break
                    except OSError: time.sleep(0.1)
                else: sys.exit("a server did not start")
            for label, _, connections, queries in cases:
                answers = [post(port, queries[-1]) for port, _ in servers.values()]
                if answers[0] != answers[1] or "errors" in answers[0]: sys.exit(f"the servers disagree on {label}")
                body = f"{tmp}/body"
                open(body, "w").write("\n".join(json.dumps({"query": q}) for q in queries))
                for port, _ in servers.values(): load(port, body, connections, 0.5)
                rows = {n: [] for n in servers}
                for i in range(a.rounds):
                    order = list(servers.items())
                    if i % 2: order.reverse()
                    for name, (port, pid) in order:
                        cpu, calls = cpu_s(pid), hits()
                        r = load(port, body, connections, a.seconds)
                        good = r["statusCodeDistribution"].get("200", 0)
                        pct = r["latencyPercentiles"]
                        rows[name].append({"rps": good / r["summary"]["total"], "p50": pct["p50"] * 1e3, "p99": pct["p99"] * 1e3, "p999": pct["p99.9"] * 1e3,
                            "cpu_us": (cpu_s(pid) - cpu) * 1e6 / max(good, 1), "calls": (hits() - calls) / max(good, 1), "rss": rss_mb(pid),
                            "bad": sum(v for k, v in r["statusCodeDistribution"].items() if k != "200") + sum(v for k, v in r["errorDistribution"].items() if "deadline" not in k)})
                result[label] = rows
                print(f"\n{label}", flush=True)
                for name, rs in rows.items():
                    m = lambda k: statistics.median(x[k] for x in rs)
                    lo, hi = min(x["rps"] for x in rs), max(x["rps"] for x in rs)
                    print(f"  {name:9} {m('rps'):7.0f} req/s ({lo:.0f} to {hi:.0f})  p50 {m('p50'):.2f}  p99 {m('p99'):.2f}  p99.9 {m('p999'):.2f} ms  "
                          f"cpu {m('cpu_us'):.0f} us/req  upstream {m('calls'):.2f}/req  rss {m('rss'):.0f} MB  bad {sum(x['bad'] for x in rs)}", flush=True)
            for p in procs[1:]: p.kill(); p.wait()
            del procs[1:]
        if a.out: json.dump(result, open(a.out, "w"), indent=1)
    finally:
        for p in procs: p.kill()

main()

#!/usr/bin/env python3
"""Measures this server and Tailcall with the same upstream, load and machine.

usage: bench/run.py OURS TAILCALL OHA [--rounds 5] [--seconds 3] [--config FILE] [--out FILE]

Both servers run the whole time, and take turns under load, so that heat and other
programs disturb both alike. Only one is under load at any moment.
"""
import argparse, json, os, re, statistics, subprocess, sys, tempfile, time, urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
QUERIES = {
    "posts with users (N+1)": "{posts{id,userId,title,user{id,name,email}}}",
    "posts": "{posts{title}}",
    "greet": "{greet}",
}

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
    p.add_argument("--rounds", type=int, default=5); p.add_argument("--seconds", type=int, default=3)
    p.add_argument("--connections", type=int, default=100)
    p.add_argument("--config", default=f"{HERE}/graphql-benchmarks.graphql"); p.add_argument("--out")
    a = p.parse_args()
    text = open(a.config).read()
    procs, tmp = [], tempfile.mkdtemp()
    try:
        procs.append(subprocess.Popen([f"{HERE}/mock/mock", "127.0.0.1:3000"]))
        for _ in range(100):
            try: urllib.request.urlopen("http://127.0.0.1:3000/posts", timeout=5).read(); break
            except OSError: time.sleep(0.1)
        servers = {}
        for name, port, exe in [("blood", 8311, a.ours), ("tailcall", 8312, a.tailcall)]:
            path = f"{tmp}/{name}.graphql"
            open(path, "w").write(text.replace("port: 8000", f"port: {port}"))
            log = open(f"{tmp}/{name}.log", "w")
            proc = subprocess.Popen([exe, "start", path], stdout=log, stderr=log, env={**os.environ, "TAILCALL_TRACKER": "false", "LOG_LEVEL": "error"})
            procs.append(proc); servers[name] = (port, proc.pid)
        for port, _ in servers.values():
            for _ in range(100):
                try: post(port, "{greet}"); break
                except OSError: time.sleep(0.1)
            else: sys.exit("a server did not start")
        for q in QUERIES.values():
            answers = [post(port, q) for port, _ in servers.values()]
            if answers[0] != answers[1]: sys.exit(f"the servers disagree on {q}")

        def load(port, q, seconds):
            out = subprocess.check_output([a.oha, "--no-tui", "--output-format", "json", "-z", f"{seconds}s", "-c", str(a.connections), "-m", "POST",
                "-H", "content-type: application/json", "-d", json.dumps({"query": q}), f"http://127.0.0.1:{port}/graphql"])
            return json.loads(out)

        result = {}
        for label, q in QUERIES.items():
            for port, _ in servers.values(): load(port, q, 1)
            rows = {n: [] for n in servers}
            for i in range(a.rounds):
                order = list(servers.items())
                if i % 2: order.reverse()
                for name, (port, pid) in order:
                    before = cpu_s(pid)
                    r = load(port, q, a.seconds)
                    good = r["statusCodeDistribution"].get("200", 0)
                    pct = r["latencyPercentiles"]
                    rows[name].append({"rps": good / r["summary"]["total"], "p50": pct["p50"] * 1e3, "p99": pct["p99"] * 1e3, "p999": pct["p99.9"] * 1e3,
                        "cpu": cpu_s(pid) - before, "rss": rss_mb(pid), "bad": sum(v for k, v in r["statusCodeDistribution"].items() if k != "200"),
                        "errors": sum(v for k, v in r["errorDistribution"].items() if "deadline" not in k)})
            result[label] = rows
            print(f"\n{label}")
            for name, rs in rows.items():
                m = lambda k: statistics.median(x[k] for x in rs)
                lo, hi = min(x["rps"] for x in rs), max(x["rps"] for x in rs)
                print(f"  {name:9} {m('rps'):9.0f} req/s ({lo:.0f} to {hi:.0f})  p50 {m('p50'):.2f} ms  p99 {m('p99'):.2f} ms  p99.9 {m('p999'):.2f} ms  "
                      f"cpu {m('cpu'):.1f} s  rss {m('rss'):.0f} MB  bad {sum(x['bad'] + x['errors'] for x in rs)}")
        if a.out: json.dump(result, open(a.out, "w"), indent=1)
    finally:
        for p in procs: p.kill()

main()

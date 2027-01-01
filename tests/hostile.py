#!/usr/bin/env python3
"""Sends broken and hostile traffic from both sides, then checks that the server still works.

usage: tests/hostile.py SERVER_BINARY
"""
import json, os, random, socket, subprocess, sys, tempfile, threading, time

UP, PORT = 4311, 4310
CONFIG = """
schema @server(port: %d) @upstream(timeout: 1, connectTimeout: 1, allowedHeaders: ["x-user"]) { query: Query }
type Query {
  ok: Item @http(url: "http://127.0.0.1:%d/ok")
  raw(name: String!): Item @http(url: "http://127.0.0.1:%d/raw/{{.args.name}}")
  list: [Item] @http(url: "http://127.0.0.1:%d/list")
  who: JSON @http(url: "http://127.0.0.1:%d/who", headers: [{key: "x-copy", value: "{{.headers.x-user}}"}])
  nobody: Item @http(url: "http://127.0.0.1:1/x")
  nowhere: Item @http(url: "http://no-such-host.invalid/x")
}
type Item { id: Int name: String! a: Item items: [Item] self: Item @http(url: "http://127.0.0.1:%d/raw/{{.value.name}}") s: String }
""" % (PORT, UP, UP, UP, UP, UP)

H = b"HTTP/1.1 200 OK\r\n"
def sized(b): return H + b"content-length: %d\r\n\r\n" % len(b) + b
RAW = {
    "garbage": b"\x00\xff nonsense\r\n\r\n", "empty": b"", "half-head": H + b"content-le", "short-body": H + b"content-length: 100\r\n\r\n{}",
    "bad-length": H + b"content-length: -5\r\n\r\n{}", "huge-length": H + b"content-length: 99999999999999999999\r\n\r\n{}",
    "big-length": H + b"content-length: 9999999999\r\n\r\n{}", "two-lengths": H + b"content-length: 2\r\ncontent-length: 3\r\n\r\n{}",
    "both": H + b"content-length: 2\r\ntransfer-encoding: chunked\r\n\r\n2\r\n{}\r\n0\r\n\r\n",
    "bad-chunk": H + b"transfer-encoding: chunked\r\n\r\nzz\r\n{}\r\n0\r\n\r\n", "huge-chunk": H + b"transfer-encoding: chunked\r\n\r\nffffffffffffffff\r\n{}",
    "chunked": H + b"transfer-encoding: chunked\r\n\r\n4;x=y\r\n{\"id\r\n5\r\n\": 7}\r\n0\r\nt: 1\r\n\r\n",
    "until-close": b"HTTP/1.0 200 OK\r\n\r\n{\"id\": 7}", "continue": b"HTTP/1.1 100 Continue\r\n\r\n" + sized(b'{"id": 7}'),
    "trailing": sized(b'{"id": 7}') + b"extra bytes", "not-json": sized(b"<html>"), "truncated-json": sized(b'{"id": '),
    "deep": sized(b'{"a":' * 100000 + b"1" + b"}" * 100000), "deep-ok": sized(b'{"a":' * 100 + b"{}" + b"}" * 100),
    "nul": sized(b'{"id": 7, "s": "\x00"}'), "bad-utf8": sized(b'{"s": "\xff\xfe"}'), "lone": sized(b'{"s": "\\ud800"}'), "redirect": b"HTTP/1.1 302 Found\r\nlocation: http://127.0.0.1:1/\r\ncontent-length: 0\r\n\r\n",
    "no-content": b"HTTP/1.1 204 No Content\r\n\r\n", "error": b"HTTP/1.1 500 X\r\ncontent-length: 5\r\n\r\noops!", "status": b"HTTP/1.1 999 X\r\ncontent-length: 0\r\n\r\n",
    "long-head": H + b"x: " + b"y" * 200000, "many-heads": H + b"x: y\r\n" * 50000 + b"\r\n", "silent": None, "slow-drip": None, "big-number": sized(b'{"id": 1e999999999}'), "switch": b"HTTP/1.1 101 X\r\n\r\n",
}

def upstream():
    s = socket.socket(); s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1); s.bind(("127.0.0.1", UP)); s.listen(512)
    def one(c):
        try:
            while True:
                data = b""
                while b"\r\n\r\n" not in data:
                    d = c.recv(65536)
                    if not d: return
                    data += d
                path = data.split()[1].decode()
                if path == "/ok": c.sendall(sized(b'{"id": 1}')); continue
                if path == "/who": c.sendall(sized(json.dumps(data.decode("latin1").split("\r\n")).encode())); continue
                if path == "/list": c.sendall(sized(json.dumps([{"id": i, "name": "silent"} for i in range(300)]).encode())); continue
                name = path[5:]
                if name == "silent": time.sleep(3); return
                if name == "slow-drip":
                    for b in H: c.sendall(bytes([b])); time.sleep(0.2)
                    return
                c.sendall(RAW.get(name, b"HTTP/1.1 404 X\r\ncontent-length: 2\r\n\r\n{}"))
                return
        except OSError: pass
        finally: c.close()
    while True:
        c, _ = s.accept(); threading.Thread(target=one, args=(c,), daemon=True).start()

def talk(data, wait=3.0, half_close=False):
    c = socket.create_connection(("127.0.0.1", PORT), timeout=wait)
    out = b""
    try:
        c.sendall(data)
        if half_close: c.shutdown(socket.SHUT_WR)
        while True:
            d = c.recv(65536)
            if not d: break
            out += d
    except OSError: pass
    finally: c.close()
    return out

def request(body, extra=b"", close=True):
    if isinstance(body, str): body = json.dumps({"query": body}).encode()
    return b"POST /graphql HTTP/1.1\r\nhost: x\r\n" + (b"connection: close\r\n" if close else b"") + extra + b"content-length: %d\r\n\r\n" % len(body) + body

def ask(query, wait=6.0, extra=b""):
    head, _, body = talk(request(query, extra), wait).partition(b"\r\n\r\n")
    return json.loads(body)

failures = 0
def check(name, good, seen=""):
    global failures
    if not good: failures += 1; print(f"FAIL {name}: {str(seen)[:300]}")

def main():
    threading.Thread(target=upstream, daemon=True).start()
    path = os.path.join(tempfile.mkdtemp(), "c.graphql"); open(path, "w").write(CONFIG)
    server = subprocess.Popen([sys.argv[1], "start", path], stderr=open(path + ".log", "w"))
    threading.excepthook = lambda a: None
    def alive():
        if server.poll() is not None: sys.exit(f"the server ended with {server.returncode}: " + open(path + ".log").read()[-1500:])
        return ask("{ok{id}}") == {"data": {"ok": {"id": 1}}}
    try:
        for _ in range(50):
            try: socket.create_connection(("127.0.0.1", PORT)).close(); break
            except OSError: time.sleep(0.1)
        check("start", alive())

        # Replies. All at once, so that the slow ones overlap.
        good = {"chunked", "until-close", "continue", "trailing"}
        results = {}
        def reply(name): results[name] = ask('{raw(name:"%s"){id s}}' % name)
        ts = [threading.Thread(target=reply, args=(n,)) for n in RAW]
        [t.start() for t in ts]; [t.join() for t in ts]
        for name in RAW:
            got = results.get(name)
            if name in good: check(f"reply {name}", got == {"data": {"raw": {"id": 7, "s": None}}}, got)
            elif name in ("no-content", "deep-ok", "lone"): check(f"reply {name}", got and "data" in got, got)
            else: check(f"reply {name}", got and "errors" in got and got["data"] == {"raw": None} or got and name == "big-number", got)
        check("after replies", alive())
        for q in ("{nobody{id}}", "{nowhere{id}}"):
            got = ask(q); check(q, "errors" in got and "127.0.0.1" not in json.dumps(got), got)
        t = time.time(); got = ask("{list{id self{id}}}", 10)
        # 300 requests that never get an answer, against a limit of 128 connections and one second.
        check("silent list", len(got.get("data", {}).get("list") or []) == 300 and time.time() - t < 4, (time.time() - t, str(got)[:200]))

        # Requests.
        status = lambda data, **k: talk(data, **k)[9:12]
        check("no host", status(b"POST /graphql HTTP/1.1\r\n\r\n") == b"400")
        check("nonsense", status(b"\x16\x03\x01\x02\x00\x01\x00\r\n\r\n") == b"400", status(b"\x16\x03\x01\x02\x00\x01\x00\r\n\r\n"))
        check("smuggling", status(b"POST /graphql HTTP/1.1\r\nhost: x\r\ncontent-length: 4\r\ntransfer-encoding: chunked\r\n\r\n0\r\n\r\n") == b"400")
        check("long head", status(b"GET / HTTP/1.1\r\nhost: x\r\nx: " + b"y" * 100000 + b"\r\n\r\n") in (b"431", b"400"))
        check("large body", status(b"POST /graphql HTTP/1.1\r\nhost: x\r\ncontent-length: 99999999\r\n\r\n") == b"413")
        check("large chunks", status(b"POST /graphql HTTP/1.1\r\nhost: x\r\ntransfer-encoding: chunked\r\n\r\nfffffff\r\n") == b"413")
        b = json.dumps({"query": "{ok{id}}"}).encode()
        chunks = b"".join(b"1\r\n" + bytes([x]) + b"\r\n" for x in b) + b"0\r\n\r\n"
        got = talk(b"POST /graphql HTTP/1.1\r\nhost: x\r\nconnection: close\r\ntransfer-encoding: chunked\r\n\r\n" + chunks)
        check("chunked body", got.endswith(b'{"data":{"ok":{"id":1}}}'), got)
        got = talk(request(b, b"expect: 100-continue\r\n"))
        check("expect", b'{"id":1}' in got, got)
        got = talk(request(b, close=False) * 50, 2.0, half_close=True)
        check("pipelined", got.count(b'{"data":{"ok":{"id":1}}}') == 50, got.count(b"200 OK"))
        c = socket.create_connection(("127.0.0.1", PORT))
        for x in request(b): c.sendall(bytes([x]))
        check("byte by byte", b'{"id":1}' in c.recv(65536)); c.close()
        for _ in range(50): c = socket.create_connection(("127.0.0.1", PORT)); c.sendall(request("{raw(name:\"silent\"){id}}")); c.close()
        got = ask("{who}", extra=b"X-User: a\tb\r\nX-Other: no\r\n")
        lines = got["data"]["who"]; check("headers", "x-copy: a\tb" in lines and "x-user: a\tb" in lines and not any("x-other" in l.lower() for l in lines), lines)
        got = ask(b'{"query":"{raw(name:\\"a\\\\r\\\\nx: y\\"){id}}"}'); check("line break in address", "errors" in got, got)

        # Queries.
        for name, q in {
            "self": "{list{...F}} fragment F on Item{id ...F}", "ring": "{ok{...A}} fragment A on Item{...B} fragment B on Item{...A}",
            "deep": "{ok" + "{a" * 5000 + "{id}" + "}" * 5001, "deep list": "{raw(name:" + "[" * 50000 + "]" * 50000 + "){id}}",
            "deep object": "{raw(name:" + "{a:" * 50000, "braces": "{" * 500000, "wide": "{" + "ok{id} " * 100000 + "}",
            "aliases": "{" + " ".join(f"a{i}:list{{self{{id}}}}" for i in range(1000)) + "}",
            "doubling": "{ok{...F0}}" + "".join(f" fragment F{i} on Item{{a{{...F{i+1}}} b:a{{...F{i+1}}}}}" for i in range(40)) + " fragment F40 on Item{id}",
            "names": "{" + " ".join(f"n{i}" for i in range(19000)) + "}", "nul": "{ok{id\x00}}", "surrogate": "{raw(name:\"\\ud800\"){id}}",
        }.items():
            t = time.time(); got = ask(q, 10); took = time.time() - t
            check(f"query {name}", "errors" in got and took < 2 * int(os.environ.get("SLOW", 1)), (took, str(got)[:200]))
        for name, body in {"deep json": b"[" * 900000, "deep object": b'{"a":' * 150000, "array": b"[]", "null": b"null", "number": b'{"query": 1}', "vars": b'{"query": "{ok{id}}", "variables": []}',
                           "not utf-8": b'{"query": "\xff"}', "empty": b""}.items():
            got = ask(body); check(f"body {name}", "errors" in got, got)
        check("after queries", alive())

        # Random damage.
        rnd = random.Random(5); base = request("query($a:String!){raw(name:$a){id ...F}} fragment F on Item{s}")
        def noise(seed):
            rnd = random.Random(seed)
            for _ in range(150):
                d = bytearray(base)
                for _ in range(rnd.randint(1, 6)):
                    i = rnd.randrange(len(d)); k = rnd.random()
                    if k < .5: d[i] = rnd.randrange(256)
                    elif k < .75: del d[i:i + rnd.randint(1, 20)]
                    else: d[i:i] = bytes(rnd.choice(b"{}[]()\"\\:$!@.0\r\n") for _ in range(rnd.randint(1, 9)))
                talk(bytes(d), 0.5, half_close=True)
        ts = [threading.Thread(target=noise, args=(i,)) for i in range(16)]
        [t.start() for t in ts]; [t.join() for t in ts]
        check("after noise", alive())
        # Everything was closed, so nothing may be left open but the kept upstream connections.
        time.sleep(1.5)
        n = subprocess.run(["lsof", "-nP", "-a", "-p", str(server.pid), "-iTCP", f"-iTCP:{PORT}", "-sTCP:ESTABLISHED,CLOSE_WAIT"], capture_output=True, text=True).stdout.count(f":{PORT}->")
        check("connections left open", n == 0, n)
        rss = int(subprocess.check_output(["ps", "-o", "rss=", "-p", str(server.pid)])) // 1024
        print(f"{'FAILED' if failures else 'ok'}, {failures} failures, {rss} MB at the end")
    finally: server.kill()
    sys.exit(1 if failures else 0)

main()

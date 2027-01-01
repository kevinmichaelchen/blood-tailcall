#!/usr/bin/env python3
"""A request body must not be able to imitate another client's headers and join that client's work.
Calls that differ only in the host, or in bytes that are not UTF-8, must not be taken for the same.

usage: tests/leak.py SERVER_BINARY
"""
import http.server, json, socket, subprocess, sys, tempfile, threading, time

class Up(http.server.BaseHTTPRequestHandler):
    def do_GET(s):
        if s.path == "/me": time.sleep(0.5)
        b = json.dumps({"who": s.headers.get("x-user"), "host": s.headers.get("host")}).encode()
        s.send_response(200); s.send_header("content-length", str(len(b))); s.end_headers(); s.wfile.write(b)
    def log_message(s, *a): pass

class Server(http.server.ThreadingHTTPServer):
    request_queue_size = 128
    def handle_error(s, *a): pass

def ready(port):
    for _ in range(200):
        try: socket.create_connection(("127.0.0.1", port)).close(); return
        except OSError: time.sleep(0.05)
    sys.exit("the server did not start")

def free():
    with socket.socket() as s: s.bind(("127.0.0.1", 0)); return s.getsockname()[1]

up = Server(("127.0.0.1", 0), Up); threading.Thread(target=up.serve_forever, daemon=True).start()
port = free()
f = tempfile.NamedTemporaryFile("w", suffix=".graphql"); f.write(f'''schema @server(port: {port}, workers: 1) @upstream(allowedHeaders: ["x-user"]) {{ query: Query }}
type Query {{ me: Me @http(url: "http://127.0.0.1:{up.server_port}/me", dedupe: true) }} type Me {{ who: String }}'''); f.flush()
p = subprocess.Popen([sys.argv[1], "start", f.name], stderr=subprocess.DEVNULL); ready(port)
def send(body, extra=b""):
    s = socket.create_connection(("127.0.0.1", port)); s.settimeout(5)
    s.sendall(b"POST /graphql HTTP/1.1\r\nhost: x\r\n" + extra + b"content-length: %d\r\n\r\n" % len(body) + body); return s
try:
    q = b'{"query":"{me{who}}"}'
    victim = send(q, b"x-user: secret-user\r\n"); time.sleep(0.15)
    tries = [send(q + b"\0x-user\0secret-user"), send(q + b"\0" * 9 + b"x-user\0secret-user"), send(q)]
    assert b"secret-user" in victim.recv(9999), "the victim got no answer"
    got = [t.recv(9999) for t in tries]
    bad = [g for g in got if b"secret-user" in g]
    # A longer request, whose length is a byte that is not UTF-8 by itself.
    q = b'{"query":"{me{who}}","operationName":null,"extensions":{"x":"%s"}}' % (b"y" * 100)
    n = lambda b: len(b).to_bytes(8, "little") + b
    victim = send(q, b"x-user: secret-user\r\n"); time.sleep(0.15)
    got = send(q + n(b"x-user") + n(b"secret-user")).recv(9999)
    assert b"secret-user" in victim.recv(9999), "the victim got no answer"
    if b"secret-user" in got: bad.append(got)
finally: p.kill()

# 300 hosts behind a proxy, all with the same path, asked twice so that the second answer is a kept one.
N = 300
port = free()
fields = "\n".join(f'h{i}: Me @http(url: "http://h{i}.test/x", dedupe: true) @cache(maxAge: 60000)' for i in range(N))
g = tempfile.NamedTemporaryFile("w", suffix=".graphql"); g.write(f'''schema @server(port: {port}, workers: 1) @upstream(httpCache: 1000, proxy: {{url: "http://127.0.0.1:{up.server_port}"}}) {{ query: Query }}
type Query {{ {fields} }} type Me {{ host: String }}'''); g.flush()
p = subprocess.Popen([sys.argv[1], "start", g.name], stderr=subprocess.DEVNULL); ready(port)
try:
    for _ in range(2):
        for part in range(0, N, 20):
            q = json.dumps({"query": "{%s}" % " ".join("h%d{host}" % i for i in range(part, part + 20))}).encode()
            s = send(q, b"connection: close\r\n"); raw = b""
            while True:
                more = s.recv(65536)
                if not more: break
                raw += more
            data = json.loads(raw.split(b"\r\n\r\n", 1)[1])["data"]
            bad += [f"{k} got {v}" for k, v in data.items() if not v or v["host"] != k + ".test"]
finally: p.kill()
print("LEAK" if bad else "ok", *bad[:5]); sys.exit(1 if bad else 0)

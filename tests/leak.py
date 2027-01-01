#!/usr/bin/env python3
"""A request body must not be able to imitate another client's headers and join that client's work.

usage: tests/leak.py SERVER_BINARY
"""
import http.server, json, socket, subprocess, sys, tempfile, threading, time

class Up(http.server.BaseHTTPRequestHandler):
    def do_GET(s):
        time.sleep(0.5)
        b = json.dumps({"who": s.headers.get("x-user")}).encode()
        s.send_response(200); s.send_header("content-length", str(len(b))); s.end_headers(); s.wfile.write(b)
    def log_message(s, *a): pass

def free():
    with socket.socket() as s: s.bind(("127.0.0.1", 0)); return s.getsockname()[1]

up = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Up); threading.Thread(target=up.serve_forever, daemon=True).start()
port = free()
f = tempfile.NamedTemporaryFile("w", suffix=".graphql"); f.write(f'''schema @server(port: {port}, workers: 1) @upstream(allowedHeaders: ["x-user"]) {{ query: Query }}
type Query {{ me: Me @http(url: "http://127.0.0.1:{up.server_port}/me", dedupe: true) }} type Me {{ who: String }}'''); f.flush()
p = subprocess.Popen([sys.argv[1], "start", f.name], stderr=subprocess.DEVNULL); time.sleep(0.5)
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
    print("LEAK" if bad else "ok", *bad); sys.exit(1 if bad else 0)
finally: p.kill()

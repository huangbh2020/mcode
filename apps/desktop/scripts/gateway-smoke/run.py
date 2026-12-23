#!/usr/bin/env python3
"""End-to-end smoke test for the VPS shared multi-host gateway (gateway.py).

Starts two fake Mcode HTTP/SSE backends, puts gateway.py in front of them, and
verifies routing, prefix stripping, SSE streaming, POST forwarding, live offline
detection, and dynamic host removal without restarting the gateway.
"""
import json
import os
import shutil
import socket
import subprocess
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.request
from http.server import BaseHTTPRequestHandler, HTTPServer


def make_handler(host_id: str, host_name: str):
    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def do_GET(self):
            if self.path.startswith("/api/health"):
                body = json.dumps(
                    {"ok": True, "hostId": host_id, "hostName": host_name}
                ).encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
            elif self.path.startswith("/api/events"):
                body = f'data: {{"host":"{host_id}"}}\n\n'.encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "text/event-stream")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
                self.wfile.flush()
            else:
                body = f"{host_id}:{self.path}".encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "text/plain; charset=utf-8")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

        def do_POST(self):
            length = int(self.headers.get("Content-Length", "0"))
            raw = self.rfile.read(length).decode("utf-8")
            body = json.dumps(
                {"host": host_id, "path": self.path, "body": raw}
            ).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

    return Handler


def free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return int(s.getsockname()[1])


def check(name: str, cond: bool, detail=None) -> None:
    if not cond:
        print(f"  FAIL {name}: {detail!r}", file=sys.stderr)
        sys.exit(1)
    print(f"  OK {name}")


def main() -> None:
    repo_root = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "..", "..", ".."))
    gateway_py = os.path.join(repo_root, "apps", "desktop", "src", "main", "relay", "gateway.py")

    srv_a = HTTPServer(("127.0.0.1", 0), make_handler("pc-a", "Home PC"))
    srv_b = HTTPServer(("127.0.0.1", 0), make_handler("pc-b", "Office PC"))
    threading.Thread(target=srv_a.serve_forever, daemon=True).start()
    threading.Thread(target=srv_b.serve_forever, daemon=True).start()

    gw_port = free_port()
    hosts_dir = tempfile.mkdtemp(prefix="mcode-gw-smoke-")

    with open(os.path.join(hosts_dir, "pc-a.json"), "w", encoding="utf-8") as f:
        json.dump(
            {"hostId": "pc-a", "hostName": "Home PC", "tunnelPort": srv_a.server_address[1], "updatedAt": 100},
            f,
        )
    with open(os.path.join(hosts_dir, "pc-b.json"), "w", encoding="utf-8") as f:
        json.dump(
            {"hostId": "pc-b", "hostName": "Office PC", "tunnelPort": srv_b.server_address[1], "updatedAt": 200},
            f,
        )

    proc = subprocess.Popen(
        [sys.executable, gateway_py, str(gw_port), hosts_dir, "127.0.0.1"],
        stdout=subprocess.DEVNULL,
        stderr=subprocess.PIPE,
    )
    try:
        base = f"http://127.0.0.1:{gw_port}"
        ready = False
        for _ in range(40):
            try:
                urllib.request.urlopen(f"{base}/__gateway/version", timeout=1).read()
                ready = True
                break
            except Exception:
                time.sleep(0.1)
        check("gateway started", ready)

        ver = json.loads(urllib.request.urlopen(f"{base}/__gateway/version").read().decode("utf-8"))
        check("version endpoint reports shared mode", ver.get("ok") and ver.get("mode") == "shared" and ver.get("version") == 1, ver)

        hosts = json.loads(urllib.request.urlopen(f"{base}/hosts.json").read().decode("utf-8"))["hosts"]
        check("hosts.json lists both online hosts", len(hosts) == 2 and all(h["online"] for h in hosts), hosts)

        html = urllib.request.urlopen(f"{base}/").read().decode("utf-8")
        check("selector HTML shows both computers", "Home PC" in html and "Office PC" in html and "/h/pc-a/" in html and "/h/pc-b/" in html)

        res_a = urllib.request.urlopen(f"{base}/h/pc-a/hello?x=1").read().decode("utf-8")
        res_b = urllib.request.urlopen(f"{base}/h/pc-b/hello?x=2").read().decode("utf-8")
        check("GET /h/pc-a strips prefix", res_a == "pc-a:/hello?x=1", res_a)
        check("GET /h/pc-b strips prefix", res_b == "pc-b:/hello?x=2", res_b)

        req = urllib.request.Request(
            f"{base}/h/pc-a/api/rpc",
            data=b'{"method":"project:list"}',
            method="POST",
            headers={"Content-Type": "application/json"},
        )
        post_res = json.loads(urllib.request.urlopen(req).read().decode("utf-8"))
        check(
            "POST body forwarded intact",
            post_res == {"host": "pc-a", "path": "/api/rpc", "body": '{"method":"project:list"}'},
            post_res,
        )

        sse = urllib.request.urlopen(f"{base}/h/pc-b/api/events").read().decode("utf-8")
        check("SSE stream forwarded", '"host":"pc-b"' in sse, sse)

        # Redirect /h/pc-a -> /h/pc-a/
        class NoRedirect(urllib.request.HTTPRedirectHandler):
            def redirect_request(self, *args, **kwargs):
                return None

        opener = urllib.request.build_opener(NoRedirect)
        try:
            opener.open(f"{base}/h/pc-a?nonce=abc")
            check("redirect without trailing slash", False, "expected 302")
        except urllib.error.HTTPError as e:
            loc = e.headers.get("Location")
            check("redirect without trailing slash preserves nonce", e.code == 302 and loc == "/h/pc-a/?nonce=abc", (e.code, loc))

        # Take pc-a offline — pc-b must stay online!
        srv_a.shutdown()
        srv_a.server_close()
        hosts2 = {
            h["hostId"]: h["online"]
            for h in json.loads(urllib.request.urlopen(f"{base}/hosts.json").read().decode("utf-8"))["hosts"]
        }
        check("pc-a offline does not affect pc-b", hosts2 == {"pc-a": False, "pc-b": True}, hosts2)
        res_b2 = urllib.request.urlopen(f"{base}/h/pc-b/still-up").read().decode("utf-8")
        check("pc-b still serves traffic", res_b2 == "pc-b:/still-up", res_b2)

        # Remove pc-a record dynamically (no gateway restart)
        os.remove(os.path.join(hosts_dir, "pc-a.json"))
        hosts3 = json.loads(urllib.request.urlopen(f"{base}/hosts.json").read().decode("utf-8"))["hosts"]
        check("dynamic host removal without restart", len(hosts3) == 1 and hosts3[0]["hostId"] == "pc-b", hosts3)

        print("GATEWAY SMOKE PASSED (11/11)")
    finally:
        proc.terminate()
        try:
            proc.wait(timeout=5)
        except subprocess.TimeoutExpired:
            proc.kill()
        srv_b.shutdown()
        srv_b.server_close()
        shutil.rmtree(hosts_dir, ignore_errors=True)


if __name__ == "__main__":
    main()

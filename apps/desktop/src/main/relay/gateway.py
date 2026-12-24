#!/usr/bin/env python3
"""Mcode shared multi-host VPS gateway (pure Python 3 stdlib, asyncio).

Lets multiple Mcode desktops share a single VPS public port via SSH reverse
tunnels (`forwardIn("127.0.0.1", 0)`). Each desktop writes a small JSON record
into `<hosts_dir>/<hostId>.json`:

    {"hostId": "pc-abc", "hostName": "Home PC", "tunnelPort": 41234, "updatedAt": 1730000000000}

Routes:
    GET /__gateway/version   -> {"ok": true, "version": 1, "mode": "shared"}
    GET /hosts.json          -> {"ok": true, "hosts": [...]} (live-probed)
    GET / | /hosts           -> Lightweight HTML host selector page
    /h/<hostId>              -> 302 redirect to /h/<hostId>/
    /h/<hostId>/<rest>       -> Stream HTTP/SSE/Range/Upload proxy to 127.0.0.1:<tunnelPort>/<rest>
    /* (legacy fallback)     -> If exactly one host is online (or most recent), proxy directly

Usage:
    python3 gateway.py <listen_port> [<hosts_dir>] [<listen_host>]
"""
import asyncio
import html
import json
import os
import re
import socket
import sys
import time
from typing import Any, Dict, List, Optional, Tuple

GATEWAY_VERSION = 1
LISTEN_HOST = "0.0.0.0"
LISTEN_PORT = 7331
HOSTS_DIR = os.path.expanduser("~/.mcode/hosts")
MAX_CONNECTIONS = 512
CHUNK_SIZE = 65536
HEADER_LIMIT = 64 * 1024
PROBE_TIMEOUT = 1.2
HOST_ID_RE = re.compile(r"^[a-zA-Z0-9_-]{1,64}$")
HOST_PREFIX_RE = re.compile(r"^/h/([a-zA-Z0-9_-]{1,64})(?:/(.*))?$")


def parse_args() -> None:
    global LISTEN_HOST, LISTEN_PORT, HOSTS_DIR
    if len(sys.argv) >= 2:
        LISTEN_PORT = int(sys.argv[1])
    if len(sys.argv) >= 3:
        HOSTS_DIR = os.path.expanduser(sys.argv[2])
    if len(sys.argv) >= 4:
        LISTEN_HOST = sys.argv[3]


def set_nodelay(writer: asyncio.StreamWriter) -> None:
    sock = writer.get_extra_info("socket")
    if sock is not None:
        try:
            sock.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
        except OSError:
            pass


def read_host_records() -> List[Dict[str, Any]]:
    records: List[Dict[str, Any]] = []
    if not os.path.isdir(HOSTS_DIR):
        return records
    try:
        names = sorted(os.listdir(HOSTS_DIR))
    except OSError:
        return records
    for name in names:
        if not name.endswith(".json"):
            continue
        full = os.path.join(HOSTS_DIR, name)
        try:
            with open(full, "r", encoding="utf-8") as f:
                data = json.load(f)
            host_id = str(data.get("hostId", "")).strip()
            tunnel_port = int(data.get("tunnelPort", 0))
            if not HOST_ID_RE.match(host_id) or not (1 <= tunnel_port <= 65535):
                continue
            records.append(
                {
                    "hostId": host_id,
                    "hostName": str(data.get("hostName") or host_id).strip()[:64],
                    "tunnelPort": tunnel_port,
                    "updatedAt": int(data.get("updatedAt") or 0),
                }
            )
        except Exception:
            continue
    records.sort(key=lambda r: (r["updatedAt"], r["hostName"]), reverse=True)
    return records


def read_host_record(host_id: str) -> Optional[Dict[str, Any]]:
    if not HOST_ID_RE.match(host_id):
        return None
    full = os.path.join(HOSTS_DIR, f"{host_id}.json")
    try:
        with open(full, "r", encoding="utf-8") as f:
            data = json.load(f)
        tunnel_port = int(data.get("tunnelPort", 0))
        if not (1 <= tunnel_port <= 65535):
            return None
        return {
            "hostId": host_id,
            "hostName": str(data.get("hostName") or host_id).strip()[:64],
            "tunnelPort": tunnel_port,
            "updatedAt": int(data.get("updatedAt") or 0),
        }
    except Exception:
        return None


async def probe_host(record: Dict[str, Any]) -> Dict[str, Any]:
    port = record["tunnelPort"]
    online = False
    host_name = record["hostName"]
    reader = None
    writer = None
    try:
        reader, writer = await asyncio.wait_for(
            asyncio.open_connection("127.0.0.1", port),
            timeout=PROBE_TIMEOUT,
        )
        writer.write(
            f"GET /api/health HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n".encode("ascii")
        )
        await writer.drain()
        raw = await asyncio.wait_for(reader.read(8192), timeout=PROBE_TIMEOUT)
        parts = raw.split(b"\r\n\r\n", 1)
        if len(parts) == 2 and parts[0].startswith(b"HTTP/1.") and b" 200 " in parts[0].split(b"\r\n", 1)[0]:
            online = True
            try:
                body = json.loads(parts[1].decode("utf-8", errors="ignore"))
                if isinstance(body, dict) and body.get("hostName"):
                    host_name = str(body["hostName"]).strip()[:64] or host_name
            except Exception:
                pass
    except Exception:
        online = False
    finally:
        if writer is not None:
            try:
                writer.close()
            except Exception:
                pass
    return {
        "hostId": record["hostId"],
        "hostName": host_name,
        "online": online,
        "path": f"/h/{record['hostId']}",
        "updatedAt": record["updatedAt"],
        "tunnelPort": port,
    }


async def list_hosts_with_status() -> List[Dict[str, Any]]:
    records = read_host_records()
    if not records:
        return []
    results = await asyncio.gather(*(probe_host(r) for r in records), return_exceptions=False)
    results.sort(key=lambda r: (1 if r["online"] else 0, r.get("updatedAt", 0)), reverse=True)
    return list(results)


async def send_response(
    writer: asyncio.StreamWriter,
    status: str,
    content_type: str,
    body: bytes,
    extra_headers: Optional[List[Tuple[str, str]]] = None,
) -> None:
    lines = [
        f"HTTP/1.1 {status}",
        f"Content-Type: {content_type}",
        f"Content-Length: {len(body)}",
        "Cache-Control: no-store",
        "Access-Control-Allow-Origin: *",
        "Access-Control-Allow-Methods: GET, POST, OPTIONS",
        "Access-Control-Allow-Headers: Authorization, Content-Type",
        "Connection: close",
    ]
    if extra_headers:
        for k, v in extra_headers:
            lines.append(f"{k}: {v}")
    head = ("\r\n".join(lines) + "\r\n\r\n").encode("utf-8")
    writer.write(head + body)
    await writer.drain()


def render_selector_html(hosts: List[Dict[str, Any]]) -> bytes:
    items: List[str] = []
    for h in hosts:
        online = bool(h["online"])
        badge_cls = "dot on" if online else "dot off"
        status_text = "在线" if online else "离线"
        hid = html.escape(str(h["hostId"]))
        hname = html.escape(str(h["hostName"]))
        href = f"/h/{hid}/"
        if online:
            items.append(
                f'<a class="host" href="{href}">'
                f'<span class="{badge_cls}"></span>'
                f'<span class="meta"><strong>{hname}</strong><small>{hid} · {status_text}</small></span>'
                f'<span class="arrow">→</span>'
                f"</a>"
            )
        else:
            items.append(
                f'<div class="host offline">'
                f'<span class="{badge_cls}"></span>'
                f'<span class="meta"><strong>{hname}</strong><small>{hid} · {status_text}</small></span>'
                f"</div>"
            )
    body_html = (
        "".join(items)
        if items
        else '<div class="empty">当前没有已连接的电脑。<br>请在电脑端打开「连接手机 → 远程访问」并连接本服务器。</div>'
    )
    doc = f"""<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover" />
<meta name="theme-color" content="#1a1d24" media="(prefers-color-scheme: dark)" />
<meta name="theme-color" content="#ffffff" media="(prefers-color-scheme: light)" />
<title>Mcode · 选择电脑</title>
<style>
:root {{ --bg:#f8fafc; --card:#ffffff; --text:#0f172a; --muted:#64748b; --border:#e2e8f0; --accent:#059669; --off:#94a3b8; }}
@media (prefers-color-scheme: dark) {{
  :root {{ --bg:#161920; --card:#1f242e; --text:#e5e7eb; --muted:#94a3b8; --border:#2e3545; --accent:#10b981; --off:#475569; }}
}}
* {{ box-sizing:border-box; }}
body {{ margin:0; font:15px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif; background:var(--bg); color:var(--text); min-height:100vh; display:flex; align-items:center; justify-content:center; padding:20px 16px; }}
main {{ width:100%; max-width:420px; }}
header {{ display:flex; align-items:center; justify-content:space-between; margin-bottom:14px; }}
h1 {{ margin:0; font-size:18px; font-weight:600; }}
.refresh {{ font-size:13px; color:var(--accent); text-decoration:none; border:1px solid var(--border); background:var(--card); padding:5px 10px; border-radius:8px; }}
.list {{ display:flex; flex-direction:column; gap:10px; }}
.host {{ display:flex; align-items:center; gap:12px; padding:14px 16px; border-radius:14px; border:1px solid var(--border); background:var(--card); color:inherit; text-decoration:none; }}
.host:active {{ opacity:.8; }}
.host.offline {{ opacity:.58; }}
.dot {{ width:10px; height:10px; border-radius:999px; flex:none; }}
.dot.on {{ background:var(--accent); box-shadow:0 0 0 3px color-mix(in srgb,var(--accent) 22%,transparent); }}
.dot.off {{ background:var(--off); }}
.meta {{ display:flex; flex-direction:column; min-width:0; flex:1; }}
.meta strong {{ font-size:15px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }}
.meta small {{ font-size:12px; color:var(--muted); font-family:ui-monospace,monospace; }}
.arrow {{ color:var(--muted); font-size:18px; }}
.empty {{ padding:28px 18px; text-align:center; border:1px dashed var(--border); border-radius:14px; color:var(--muted); font-size:13px; background:var(--card); }}
</style>
</head>
<body>
<main>
  <header>
    <h1>Mcode · 选择电脑</h1>
    <a class="refresh" href="/">刷新</a>
  </header>
  <section class="list">{body_html}</section>
</main>
</body>
</html>"""
    return doc.encode("utf-8")


async def pipe_bidirectional(
    reader: asyncio.StreamReader, writer: asyncio.StreamWriter
) -> None:
    try:
        while True:
            data = await reader.read(CHUNK_SIZE)
            if not data:
                break
            writer.write(data)
            await writer.drain()
    except Exception:
        pass
    finally:
        try:
            if writer.can_write_eof():
                writer.write_eof()
        except Exception:
            pass


async def forward_http(
    client_reader: asyncio.StreamReader,
    client_writer: asyncio.StreamWriter,
    method: str,
    target_path: str,
    version: str,
    headers: List[Tuple[str, str]],
    body_prefix: bytes,
    tunnel_port: int,
) -> None:
    remote_writer = None
    try:
        remote_reader, remote_writer = await asyncio.wait_for(
            asyncio.open_connection("127.0.0.1", tunnel_port),
            timeout=5.0,
        )
        set_nodelay(remote_writer)
        out_headers: List[str] = [f"{method} {target_path} {version}"]
        for k, v in headers:
            if k.lower() == "connection":
                continue
            out_headers.append(f"{k}: {v}")
        out_headers.append("Connection: close")
        remote_writer.write(("\r\n".join(out_headers) + "\r\n\r\n").encode("latin-1", errors="ignore"))
        if body_prefix:
            remote_writer.write(body_prefix)
        await remote_writer.drain()

        await asyncio.gather(
            pipe_bidirectional(client_reader, remote_writer),
            pipe_bidirectional(remote_reader, client_writer),
            return_exceptions=True,
        )
    except Exception:
        try:
            await send_response(
                client_writer,
                "502 Bad Gateway",
                "application/json; charset=utf-8",
                b'{"ok":false,"error":"host offline or unreachable"}',
            )
        except Exception:
            pass
    finally:
        if remote_writer is not None:
            try:
                remote_writer.close()
            except Exception:
                pass


def parse_request_head(raw_head: bytes) -> Optional[Tuple[str, str, str, List[Tuple[str, str]]]]:
    try:
        text = raw_head.decode("latin-1")
        lines = text.split("\r\n")
        if not lines:
            return None
        req_line = lines[0].split(" ", 2)
        if len(req_line) != 3:
            return None
        method, target, version = req_line
        headers: List[Tuple[str, str]] = []
        for line in lines[1:]:
            if not line:
                continue
            idx = line.find(":")
            if idx <= 0:
                continue
            headers.append((line[:idx].strip(), line[idx + 1 :].strip()))
        return method, target, version, headers
    except Exception:
        return None


async def read_http_head(reader: asyncio.StreamReader) -> Tuple[Optional[bytes], bytes]:
    buf = bytearray()
    while len(buf) < HEADER_LIMIT:
        chunk = await reader.read(4096)
        if not chunk:
            return None, b""
        buf.extend(chunk)
        idx = buf.find(b"\r\n\r\n")
        if idx >= 0:
            return bytes(buf[:idx]), bytes(buf[idx + 4 :])
    return None, b""


async def handle_client(
    sem: asyncio.Semaphore,
    client_reader: asyncio.StreamReader,
    client_writer: asyncio.StreamWriter,
) -> None:
    async with sem:
        set_nodelay(client_writer)
        try:
            raw_head, body_prefix = await asyncio.wait_for(read_http_head(client_reader), timeout=15.0)
            if not raw_head:
                return
            parsed = parse_request_head(raw_head)
            if not parsed:
                await send_response(client_writer, "400 Bad Request", "text/plain; charset=utf-8", b"bad request")
                return
            method, target, version, headers = parsed
            path, sep, query = target.partition("?")
            qs = f"?{query}" if sep else ""

            if method == "OPTIONS":
                await send_response(client_writer, "204 No Content", "text/plain; charset=utf-8", b"")
                return

            if path == "/__gateway/version":
                payload = json.dumps(
                    {"ok": True, "version": GATEWAY_VERSION, "mode": "shared"}
                ).encode("utf-8")
                await send_response(client_writer, "200 OK", "application/json; charset=utf-8", payload)
                return

            if path == "/hosts.json":
                hosts = await list_hosts_with_status()
                public_hosts = [
                    {
                        "hostId": h["hostId"],
                        "hostName": h["hostName"],
                        "online": h["online"],
                        "path": h["path"],
                        "updatedAt": h["updatedAt"],
                    }
                    for h in hosts
                ]
                payload = json.dumps({"ok": True, "hosts": public_hosts}).encode("utf-8")
                await send_response(client_writer, "200 OK", "application/json; charset=utf-8", payload)
                return

            m = HOST_PREFIX_RE.match(path)
            if m:
                host_id = m.group(1)
                rest = m.group(2)
                if rest is None:
                    # Redirect /h/<id> -> /h/<id>/ so relative asset URLs resolve under the prefix.
                    await send_response(
                        client_writer,
                        "302 Found",
                        "text/plain; charset=utf-8",
                        b"",
                        [("Location", f"/h/{host_id}/{qs}")],
                    )
                    return
                record = read_host_record(host_id)
                if not record:
                    await send_response(
                        client_writer,
                        "404 Not Found",
                        "application/json; charset=utf-8",
                        b'{"ok":false,"error":"unknown host"}',
                    )
                    return
                forwarded_path = f"/{rest}{qs}"
                await forward_http(
                    client_reader,
                    client_writer,
                    method,
                    forwarded_path,
                    version,
                    headers,
                    body_prefix,
                    record["tunnelPort"],
                )
                return

            if path in ("/", "/hosts", "/hosts/"):
                hosts = await list_hosts_with_status()
                # If a legacy pairing link (`/?nonce=...`) arrives and exactly one host is online,
                # forward straight into it so single-host users keep working seamlessly.
                if "nonce=" in query:
                    online_hosts = [h for h in hosts if h["online"]]
                    if len(online_hosts) == 1:
                        await send_response(
                            client_writer,
                            "302 Found",
                            "text/plain; charset=utf-8",
                            b"",
                            [("Location", f"/h/{online_hosts[0]['hostId']}/{qs}")],
                        )
                        return
                await send_response(
                    client_writer,
                    "200 OK",
                    "text/html; charset=utf-8",
                    render_selector_html(hosts),
                )
                return

            # Legacy fallback: route bare /api/* or /assets/* when a single host is online.
            hosts = await list_hosts_with_status()
            online_hosts = [h for h in hosts if h["online"]]
            if online_hosts:
                await forward_http(
                    client_reader,
                    client_writer,
                    method,
                    target,
                    version,
                    headers,
                    body_prefix,
                    online_hosts[0]["tunnelPort"],
                )
                return

            await send_response(
                client_writer,
                "404 Not Found",
                "application/json; charset=utf-8",
                b'{"ok":false,"error":"no online host"}',
            )
        except Exception:
            pass
        finally:
            try:
                client_writer.close()
            except Exception:
                pass


async def create_server() -> asyncio.AbstractServer:
    os.makedirs(HOSTS_DIR, exist_ok=True)
    sem = asyncio.Semaphore(MAX_CONNECTIONS)
    return await asyncio.start_server(
        lambda r, w: handle_client(sem, r, w),
        host=LISTEN_HOST,
        port=LISTEN_PORT,
        backlog=128,
        reuse_address=True,
    )


async def run_server() -> None:
    server = await create_server()
    async with server:
        await server.serve_forever()


def main() -> None:
    parse_args()
    if hasattr(asyncio, "run"):
        asyncio.run(run_server())
        return
    # Python 3.6 fallback: asyncio.run() and Server.serve_forever() were added in 3.7.
    loop = asyncio.get_event_loop()
    server = None
    try:
        server = loop.run_until_complete(create_server())
        loop.run_forever()
    except KeyboardInterrupt:
        pass
    finally:
        if server is not None:
            server.close()
            try:
                loop.run_until_complete(server.wait_closed())
            except Exception:
                pass
        try:
            tasks = asyncio.Task.all_tasks(loop)
            for task in tasks:
                task.cancel()
            if tasks:
                loop.run_until_complete(asyncio.gather(*tasks, return_exceptions=True))
        except Exception:
            pass
        loop.close()


if __name__ == "__main__":
    main()

#!/usr/bin/env python3
"""Mcode relay forwarder — single-threaded asyncio TCP forwarder for the VPS.

Bridges a public port (where the phone connects) to the SSH reverse-tunnel's
localhost binding. Pure Python 3 stdlib, zero external dependencies, low latency
(TCP_NODELAY), bounded concurrency, and clean half-close teardown.

Usage:
    python3 forwarder.py <listen_port> <target_port> [<listen_host> <target_host>]

Defaults: listen on 0.0.0.0, target 127.0.0.1.
"""
import asyncio
import socket
import sys

LISTEN_HOST = "0.0.0.0"
LISTEN_PORT = 7331
TARGET_HOST = "127.0.0.1"
TARGET_PORT = 17891
MAX_CONNECTIONS = 512
CHUNK_SIZE = 65536


def parse_args():
    global LISTEN_HOST, LISTEN_PORT, TARGET_HOST, TARGET_PORT
    if len(sys.argv) >= 3:
        LISTEN_PORT = int(sys.argv[1])
        TARGET_PORT = int(sys.argv[2])
    if len(sys.argv) >= 4:
        LISTEN_HOST = sys.argv[3]
    if len(sys.argv) >= 5:
        TARGET_HOST = sys.argv[4]


def set_nodelay(writer: asyncio.StreamWriter) -> None:
    sock = writer.get_extra_info("socket")
    if sock is not None:
        try:
            sock.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
        except OSError:
            pass


async def pipe(reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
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


async def run_server() -> None:
    sem = asyncio.Semaphore(MAX_CONNECTIONS)

    async def handle(
        client_reader: asyncio.StreamReader,
        client_writer: asyncio.StreamWriter,
    ) -> None:
        async with sem:
            set_nodelay(client_writer)
            remote_writer = None
            try:
                remote_reader, remote_writer = await asyncio.wait_for(
                    asyncio.open_connection(TARGET_HOST, TARGET_PORT),
                    timeout=5.0,
                )
                set_nodelay(remote_writer)
                await asyncio.gather(
                    pipe(client_reader, remote_writer),
                    pipe(remote_reader, client_writer),
                    return_exceptions=True,
                )
            except Exception:
                pass
            finally:
                for w in (remote_writer, client_writer):
                    if w is not None:
                        try:
                            w.close()
                        except Exception:
                            pass

    server = await asyncio.start_server(
        handle,
        host=LISTEN_HOST,
        port=LISTEN_PORT,
        backlog=128,
        reuse_address=True,
    )
    async with server:
        await server.serve_forever()


def main() -> None:
    parse_args()
    asyncio.run(run_server())


if __name__ == "__main__":
    main()

#!/usr/bin/env python3
"""Synthetic HTTPS/SSE endpoint; loopback by default, optional interface bind."""
import argparse
import datetime
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import ipaddress
import json
from pathlib import Path
import ssl
import time
import zlib


def certificates(path, host="127.0.0.1"):
    from cryptography import x509
    from cryptography.hazmat.primitives import hashes, serialization
    from cryptography.hazmat.primitives.asymmetric import rsa
    from cryptography.x509.oid import NameOID
    path.mkdir(parents=True, exist_ok=True, mode=0o700)
    if (path / "server.pem").exists():
        return
    now = datetime.datetime.now(datetime.timezone.utc)
    root_key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    root_name = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, "SimPortal Synthetic Fixture CA")])
    root = x509.CertificateBuilder().subject_name(root_name).issuer_name(root_name).public_key(root_key.public_key()).serial_number(x509.random_serial_number()).not_valid_before(now - datetime.timedelta(minutes=1)).not_valid_after(now + datetime.timedelta(days=7)).add_extension(x509.BasicConstraints(ca=True, path_length=0), critical=True).sign(root_key, hashes.SHA256())
    key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    addresses = list({"127.0.0.1", host})
    names = [x509.DNSName("localhost")] + [x509.IPAddress(ipaddress.ip_address(ip)) for ip in addresses]
    cert = x509.CertificateBuilder().subject_name(x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, "localhost")])).issuer_name(root_name).public_key(key.public_key()).serial_number(x509.random_serial_number()).not_valid_before(now - datetime.timedelta(minutes=1)).not_valid_after(now + datetime.timedelta(days=7)).add_extension(x509.SubjectAlternativeName(names), critical=False).add_extension(x509.BasicConstraints(ca=False, path_length=None), critical=True).sign(root_key, hashes.SHA256())
    (path / "root.pem").write_bytes(root.public_bytes(serialization.Encoding.PEM))
    (path / "server.pem").write_bytes(cert.public_bytes(serialization.Encoding.PEM))
    (path / "server.der").write_bytes(cert.public_bytes(serialization.Encoding.DER))
    (path / "server.key").write_bytes(key.private_bytes(serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8, serialization.NoEncryption()))
    (path / "server.key").chmod(0o600)


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    def log_message(self, *args):
        pass

    def do_POST(self):
        body = self.rfile.read(int(self.headers.get("content-length", 0)))
        self.reply({"echo": json.loads(body), "ok": True, "token": "synthetic-secret"})

    def do_GET(self):
        if self.path.startswith(("/sse", "/gzip-sse")):
            compressed = self.path.startswith("/gzip-sse")
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream; charset=utf-8")
            self.send_header("Cache-Control", "no-cache")
            self.send_header("Transfer-Encoding", "chunked")
            if compressed:
                self.send_header("Content-Encoding", "gzip")
            self.end_headers()
            compressor = zlib.compressobj(wbits=31) if compressed else None
            try:
                for index in range(12):
                    data = f': heartbeat\r\nretry: 1000\r\nid: {index}\r\nevent: update\r\ndata: {{"index":{index},"text":"café 🦊",\r\ndata: "sent":{time.time()}}}\r\n\r\n'.encode()
                    chunks = [data[:7], data[7:-5], data[-5:]]
                    for chunk in chunks:
                        if compressor:
                            chunk = compressor.compress(chunk) + compressor.flush(zlib.Z_SYNC_FLUSH)
                        self.wfile.write(f"{len(chunk):X}\r\n".encode() + chunk + b"\r\n")
                        self.wfile.flush()
                    time.sleep(0.25)
                # Keep the connection open to prove events do not wait for EOF.
                time.sleep(12)
                if compressor:
                    chunk = compressor.flush()
                    self.wfile.write(f"{len(chunk):X}\r\n".encode() + chunk + b"\r\n")
                self.wfile.write(b"0\r\n\r\n")
                self.wfile.flush()
            except (BrokenPipeError, ConnectionResetError, ssl.SSLError):
                pass
        elif self.path.startswith("/large"):
            self.reply({"data": "x" * 200000})
        else:
            self.reply({"ok": True, "source": "synthetic-fixture"})

    def reply(self, value):
        data = json.dumps(value).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Set-Cookie", "session=synthetic-secret")
        self.end_headers()
        self.wfile.write(data)


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--state", type=Path, required=True)
    parser.add_argument("--port", type=int, default=19443)
    parser.add_argument("--bind", default="127.0.0.1", help="Bind a specific interface address for local-capture testing")
    args = parser.parse_args()
    certificates(args.state, args.bind)
    server = ThreadingHTTPServer((args.bind, args.port), Handler)
    context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    context.load_cert_chain(args.state / "server.pem", args.state / "server.key")
    server.socket = context.wrap_socket(server.socket, server_side=True)
    print(json.dumps({"ready": True, "port": server.server_port}), flush=True)
    server.serve_forever()

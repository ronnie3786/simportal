#!/usr/bin/env python3
"""Create SimPortal's private interception CA after the pinned venv is installed."""
import argparse
from importlib.metadata import version
import json
import os
from pathlib import Path
import tempfile

from mitmproxy.certs import CertStore

def private_dir(value):
    path = Path(value).expanduser().resolve()
    path.mkdir(parents=True, exist_ok=True, mode=0o700)
    os.chmod(path, 0o700)
    return path


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--state", required=True)
    parser.add_argument("--lock", required=True)
    args = parser.parse_args()
    lock = json.loads(Path(args.lock).read_text())
    expected = lock["packages"]
    actual = {name: version(name) for name in expected}
    if actual != expected:
        raise RuntimeError(f"Pinned network runtime mismatch: {actual!r}")
    state = private_dir(args.state)
    ca = private_dir(state / "ca")
    CertStore.from_store(str(ca), "mitmproxy", 2048)
    cert = ca / "mitmproxy-ca-cert.pem"
    if not cert.is_file():
        raise RuntimeError("Private CA generation failed")
    manifest = {"schemaVersion": 1, "python": "3.12",
                "requirementsSha256": lock["requirementsSha256"], "packages": actual}
    fd, temporary = tempfile.mkstemp(prefix="runtime.", suffix=".tmp", dir=state)
    try:
        with os.fdopen(fd, "w") as stream:
            json.dump(manifest, stream, separators=(",", ":"))
            stream.write("\n")
        os.chmod(temporary, 0o600)
        os.replace(temporary, state / "runtime.json")
    finally:
        try:
            os.unlink(temporary)
        except FileNotFoundError:
            pass


if __name__ == "__main__":
    main()

"""Compatibility entry point for the POC harness; production code lives in network/."""
from pathlib import Path

source = Path(__file__).resolve().parents[2] / "network" / "addon.py"
exec(compile(source.read_bytes(), str(source), "exec"), globals())

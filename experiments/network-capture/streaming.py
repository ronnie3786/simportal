"""Compatibility import for the POC tests; production code lives in network/."""
from pathlib import Path

source = Path(__file__).resolve().parents[2] / "network" / "streaming.py"
exec(compile(source.read_bytes(), str(source), "exec"), globals())

#!/usr/bin/env python3
"""Print fenced launchd_sim identities for exact simulator UDIDs."""
import argparse
import json
from pathlib import Path
import uuid

from identity import simulator_boots


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--known")
    parser.add_argument("udid", nargs="*")
    args = parser.parse_args()
    udids = {str(uuid.UUID(value)).upper() for value in args.udid}
    known = {}
    if args.known:
        try:
            candidate = json.loads(Path(args.known).read_text()).get("boots", {})
            if isinstance(candidate, dict):
                known = candidate
        except (OSError, TypeError, ValueError, json.JSONDecodeError):
            pass
    print(json.dumps(simulator_boots(udids, known), separators=(",", ":")))


if __name__ == "__main__":
    main()

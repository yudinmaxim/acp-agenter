#!/usr/bin/env python3
"""Merge the Docker tool pool from the repo template into the live hostrunner whitelist.

Run on the HOST (the live config is deliberately outside every container mount):

    python3 host-runner/sync-docker-tools.py

The daemon watches the config mtime and reloads on the next tick — no restart
needed. Existing entries are never overwritten, so operator edits survive.
"""

import json
import os
import sys
from pathlib import Path

TEMPLATE = Path(__file__).with_name("tools.json")
LIVE = Path(os.environ.get("HOME", "/home/maxim")) / ".aag-host-runner" / "tools.json"


def main() -> int:
    template = json.loads(TEMPLATE.read_text(encoding="utf-8"))
    live = json.loads(LIVE.read_text(encoding="utf-8"))
    tools = live.setdefault("tools", {})

    added = []
    for name, spec in template.get("tools", {}).items():
        if not name.startswith("docker_"):
            continue
        if name in tools:
            continue
        tools[name] = spec
        added.append(name)

    if not added:
        print("Docker tools already present in", LIVE)
        return 0

    tmp = LIVE.with_name(f".{LIVE.name}.{os.getpid()}.tmp")
    tmp.write_text(json.dumps(live, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    os.chmod(tmp, LIVE.stat().st_mode)
    os.replace(tmp, LIVE)
    print("Added to", LIVE, ":", ", ".join(added))
    print("The daemon reloads the whitelist on mtime; the dashboard list updates from its snapshot.")
    return 0


if __name__ == "__main__":
    sys.exit(main())

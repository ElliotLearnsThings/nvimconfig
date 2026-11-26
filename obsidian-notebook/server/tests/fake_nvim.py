"""Stands in for nvim in the server tests.

Called with the server's real command line; behaves as FAKE_NVIM_MODE says:
  ok            writes a successful result: the note text plus a marker line
  crash         prints to stderr and exits 3 without a result
  driver-error  writes {ok: false, error}
  sleep         sleeps far past any test timeout
FAKE_NVIM_ARGS, when set, receives the argv as JSON.
"""

import json
import os
import sys
import time

argv = sys.argv[1:]
if os.environ.get("FAKE_NVIM_ARGS"):
    with open(os.environ["FAKE_NVIM_ARGS"], "w") as f:
        json.dump({"argv": argv, "config": os.environ.get("NOTEBOOK_NVIM_CONFIG")}, f)

script = argv.index("-l")
note, out, until, timeout_ms = argv[script + 2 : script + 6]
mode = os.environ.get("FAKE_NVIM_MODE", "ok")

if mode == "crash":
    print("E5113: something broke", file=sys.stderr)
    sys.exit(3)
if mode == "sleep":
    time.sleep(60)
    sys.exit(0)

if mode == "driver-error":
    result = {"ok": False, "error": "remote.lua:12: boom"}
else:
    with open(note) as f:
        text = f.read()
    result = {
        "ok": True,
        "content": text + f"<!-- ran until {until} -->\n",
        "session": "0123456789ab",
        "data_dir": os.environ.get("FAKE_NVIM_DATA", "/nonexistent"),
        "ran": {"python": 1, "julia": 0},
        "messages": [
            {"level": 4, "text": "notebook: block 1 failed\nValueError: boom"},
            {"level": 3, "text": "notebook: uv add foo failed"},
            {"level": 2, "text": "notebook: activated"},
        ],
    }
with open(out, "w") as f:
    json.dump(result, f)

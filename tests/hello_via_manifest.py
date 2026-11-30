"""Check a registered helper the way a browser starts it (used by CI).

Usage: python tests/hello_via_manifest.py <native messaging manifest.json>

Reads the manifest the installer registered, starts the program it points
to, sends a framed {"op": "hello"} and checks the reply. On Windows, pass the
manifest path from the registry key.
"""

import json
import struct
import subprocess
import sys


def main(path):
    with open(path, encoding="utf-8") as f:  # a UTF-8 BOM would fail here, as in browsers
        manifest = json.load(f)
    msg = json.dumps({"id": 1, "op": "hello"}).encode()
    out = subprocess.run(
        [manifest["path"]], input=struct.pack("@I", len(msg)) + msg, capture_output=True, timeout=120
    ).stdout
    (n,) = struct.unpack("@I", out[:4])
    reply = json.loads(out[4:4 + n])
    print(path, "->", reply)
    return 0 if reply.get("ok") else 1


if __name__ == "__main__":
    sys.exit(main(sys.argv[1]))

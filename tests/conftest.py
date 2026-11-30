"""Test fixtures: a throwaway SNMP agent (tests/agent.py) and built extensions."""

import os
import socket
import subprocess
import sys
import time
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "host"))
sys.path.insert(0, str(ROOT / "scripts"))


def _free_udp_port():
    with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


@pytest.fixture(scope="session")
def agent():
    """Start tests/agent.py on a free UDP port; yield its connection details."""
    port = _free_udp_port()
    proc = subprocess.Popen(
        [sys.executable, str(ROOT / "tests" / "agent.py"), str(port)],
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
    )
    deadline = time.monotonic() + 30
    line = ""
    while time.monotonic() < deadline:
        line = proc.stdout.readline()
        if "ready" in line or proc.poll() is not None:
            break
    if "ready" not in line:
        proc.kill()
        pytest.fail("test agent did not start: %s%s" % (line, proc.stdout.read() if proc.stdout else ""))
    yield {
        "host": "127.0.0.1",
        "port": port,
        "community": "public",
        "v3": {
            "user": "authPrivUser",
            "securityLevel": "authPriv",
            "authProtocol": "SHA",
            "authKey": "authpass123",
            "privProtocol": "AES",
            "privKey": "privpass123",
        },
    }
    proc.terminate()
    try:
        proc.wait(timeout=10)
    except subprocess.TimeoutExpired:  # pragma: no cover
        proc.kill()


@pytest.fixture(scope="session")
def closed_udp_port():
    """A UDP port nothing listens on (requests to it time out)."""
    return _free_udp_port()


@pytest.fixture(scope="session")
def built(tmp_path_factory):
    """Build both extensions once per session; return {"chrome": path, "firefox": path}."""
    import build as build_mod

    out = tmp_path_factory.mktemp("build")
    return {
        target: build_mod.build(target, out / target, version=os.environ.get("TEST_EXT_VERSION"))
        for target in build_mod.TARGETS
    }

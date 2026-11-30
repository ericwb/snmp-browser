"""Unit and integration tests for the native helper."""

import io
import json
import struct

import pytest

import snmp_browser_host as h
from pysnmp.proto import rfc1902


def frame(obj):
    data = json.dumps(obj).encode()
    return struct.pack("@I", len(data)) + data


def run_host(*msgs):
    out = io.BytesIO()
    h.main(io.BytesIO(b"".join(frame(m) for m in msgs)), out)
    out.seek(0)
    replies = []
    while True:
        m = h.read_message(out)
        if m is None:
            return replies
        replies.append(m)


@pytest.fixture
def session():
    s = h.Session()
    yield s
    s.close()


def connect(session, agent, **kw):
    req = {"host": agent["host"], "port": agent["port"], "version": "2c", "community": agent["community"],
           "timeout": 2, "retries": 1}
    req.update(kw)
    return session.connect(req)


def by_oid(varbinds):
    return {v["oid"]: v for v in varbinds}


# -- framing -----------------------------------------------------------------


def test_hello():
    (reply,) = run_host({"id": 1, "op": "hello"})
    assert reply["ok"] and reply["id"] == 1
    assert reply["result"]["protocol"] == h.PROTOCOL_VERSION
    assert reply["result"]["version"] == h.__version__
    assert reply["result"]["pysnmp"]


def test_unknown_op_and_not_connected():
    replies = run_host({"id": 1, "op": "nope"}, {"id": 2, "op": "get", "oids": ["1.3.6.1.2.1.1.1.0"]})
    assert replies[0] == {"id": 1, "ok": False, "error": "Unknown operation: nope"}
    assert replies[1] == {"id": 2, "ok": False, "error": "Not connected."}


def test_large_messages_are_chunked():
    out = io.BytesIO()
    h.write_message(out, {"id": 7, "ok": True, "result": "x" * (h.MAX_MESSAGE * 2)})
    out.seek(0)
    frames = []
    while (m := h.read_message(out)) is not None:
        frames.append(m)
    assert len(frames) > 1 and all(f["id"] == 7 for f in frames)
    assert all(len(json.dumps(f)) < 1024 * 1024 for f in frames)
    assert json.loads("".join(f["data"] for f in frames))["result"] == "x" * (h.MAX_MESSAGE * 2)


# -- value encoding --------------------------------------------------------------


@pytest.mark.parametrize(
    "value, expected",
    [
        (rfc1902.OctetString(b"eth0"), {"type": "OctetString", "value": "eth0", "hex": "65746830"}),
        (rfc1902.OctetString(b"name\x00"), {"type": "OctetString", "value": "name", "hex": "6e616d6500"}),
        (rfc1902.OctetString(bytes.fromhex("001a2b")), {"type": "OctetString", "value": None, "hex": "001a2b"}),
        (rfc1902.Integer32(-5), {"type": "Integer32", "value": "-5"}),
        (rfc1902.Counter32(7), {"type": "Counter32", "value": "7"}),
        (rfc1902.Gauge32(8), {"type": "Gauge32", "value": "8"}),
        (rfc1902.TimeTicks(123456), {"type": "TimeTicks", "value": "123456"}),
        (rfc1902.Counter64(2**63 + 1), {"type": "Counter64", "value": str(2**63 + 1)}),
        (rfc1902.IpAddress("192.0.2.1"), {"type": "IpAddress", "value": "192.0.2.1"}),
        (rfc1902.ObjectIdentifier("1.3.6.1.4.1.8072"), {"type": "ObjectIdentifier", "value": "1.3.6.1.4.1.8072"}),
    ],
)
def test_encode_value(value, expected):
    assert h.encode_value(value) == expected


@pytest.mark.parametrize("text", ["", "1.3.x", "-1.3", "1." + "1." * 200 + "1"])
def test_parse_oid_rejects_bad_oids(text):
    with pytest.raises(h.HostError):
        h.parse_oid(text)


def test_parse_oid_accepts_leading_dot():
    assert h.parse_oid(".1.3.6.1") == (1, 3, 6, 1)


# -- against the test agent ---------------------------------------------------------


@pytest.mark.parametrize("version", ["1", "2c"])
def test_connect_community(session, agent, version):
    info = connect(session, agent, version=version)
    assert info["version"] == version
    assert info["server"] == "127.0.0.1:%d" % agent["port"]
    system = by_oid(info["system"])
    assert "PySNMP" in system["1.3.6.1.2.1.1.1.0"]["value"]
    assert system["1.3.6.1.2.1.1.2.0"]["type"] == "ObjectIdentifier"
    assert system["1.3.6.1.2.1.1.3.0"]["type"] == "TimeTicks"


def test_connect_v3_authpriv(session, agent):
    info = connect(session, agent, version="3", **agent["v3"])
    assert info["who"] == "authPrivUser" and info["securityLevel"] == "authPriv"
    assert by_oid(info["system"])["1.3.6.1.2.1.1.1.0"]["value"]
    assert any(v["oid"].startswith(h.SNMP_ENGINE_OID) for v in info["engine"])


def test_connect_v3_authnopriv(session, agent):
    info = connect(session, agent, version="3", user="authOnlyUser", securityLevel="authNoPriv",
                   authProtocol="SHA256", authKey="authpass123")
    assert info["system"]


def test_v3_wrong_passphrase_fails(session, agent):
    v3 = dict(agent["v3"], authKey="wrongpass1")
    with pytest.raises(h.HostError):
        connect(session, agent, version="3", timeout=0.5, retries=0, **v3)
    assert session.target is None


def test_short_passphrase_is_rejected(session, agent):
    with pytest.raises(h.HostError, match="at least 8"):
        connect(session, agent, version="3", **dict(agent["v3"], privKey="short"))


def test_wrong_community_times_out_with_hint(session, agent):
    with pytest.raises(h.HostError, match="community string"):
        connect(session, agent, community="nope", timeout=0.5, retries=0)


def test_nothing_listening_times_out(session, closed_udp_port):
    with pytest.raises(h.HostError, match="No response"):
        session.connect({"host": "127.0.0.1", "port": closed_udp_port, "timeout": 0.3, "retries": 0})


def test_unresolvable_host(session):
    with pytest.raises(h.HostError, match="resolve"):
        session.connect({"host": "no-such-host.invalid", "timeout": 0.3, "retries": 0})


def test_get_scalars_and_missing(session, agent):
    connect(session, agent)
    res = session.get({"oids": ["1.3.6.1.2.1.2.2.1.2.2", "1.3.6.1.2.1.31.1.1.1.6.2", "1.3.6.1.2.1.1.99.0"]})
    vbs = res["varbinds"]
    assert vbs[0] == {"oid": "1.3.6.1.2.1.2.2.1.2.2", "type": "OctetString", "value": "eth0", "hex": "65746830"}
    assert vbs[1] == {"oid": "1.3.6.1.2.1.31.1.1.1.6.2", "type": "Counter64", "value": str(2**40 + 7)}
    assert vbs[2]["type"] in ("noSuchObject", "noSuchInstance")


def test_get_v1_missing_reports_nosuchname(session, agent):
    connect(session, agent, version="1")
    with pytest.raises(h.HostError, match="noSuchName at 1.3.6.1.2.1.1.99.0"):
        session.get({"oids": ["1.3.6.1.2.1.1.1.0", "1.3.6.1.2.1.1.99.0"]})


def test_binary_octet_string(session, agent):
    connect(session, agent)
    (vb,) = session.get({"oids": ["1.3.6.1.2.1.2.2.1.6.2"]})["varbinds"]
    assert vb == {"oid": "1.3.6.1.2.1.2.2.1.6.2", "type": "OctetString", "value": None, "hex": "001a2b3c4d5e"}


@pytest.mark.parametrize("version", ["1", "2c"])
def test_next(session, agent, version):
    connect(session, agent, version=version)
    (vb,) = session.next({"oid": "1.3.6.1.2.1.2.2.1.2"})["varbinds"]
    assert vb["oid"] == "1.3.6.1.2.1.2.2.1.2.1" and vb["value"] == "lo0"


@pytest.mark.parametrize("version", ["1", "2c", "3"])
def test_walk_table(session, agent, version):
    extra = agent["v3"] if version == "3" else {}
    connect(session, agent, version=version, **extra)
    res = session.walk({"oid": "1.3.6.1.2.1.2.2"})
    assert res["done"] and res["after"] is None
    oids = [v["oid"] for v in res["varbinds"]]
    assert oids[:3] == ["1.3.6.1.2.1.2.2.1.1.1", "1.3.6.1.2.1.2.2.1.1.2", "1.3.6.1.2.1.2.2.1.1.3"]
    assert len(oids) == 6 * 3
    assert all(o.startswith("1.3.6.1.2.1.2.2.") for o in oids)


@pytest.mark.parametrize("version", ["1", "2c"])
def test_walk_pages(session, agent, version):
    connect(session, agent, version=version)
    seen, after, pages = [], None, 0
    while True:
        res = session.walk({"oid": "1.3.6.1.4.1.99999", "after": after, "limit": 500})
        pages += 1
        seen += res["varbinds"]
        if res["done"]:
            break
        after = res["after"]
        assert after == seen[-1]["oid"]
    assert pages == 3
    assert [int(v["value"]) for v in seen] == list(range(1, 1301))


def test_walk_last_object_in_mib_ends_cleanly(session, agent):
    connect(session, agent)
    res = session.walk({"oid": "1.3.6.1.4.1.99999.1.1300"})
    assert res["done"] and [v["value"] for v in res["varbinds"]] == ["1300"]


def test_walk_empty_subtree(session, agent):
    connect(session, agent)
    res = session.walk({"oid": "1.3.6.1.4.1.12345"})
    assert res == {"varbinds": [], "done": True, "after": None}


def test_walk_after_outside_subtree_rejected(session, agent):
    connect(session, agent)
    with pytest.raises(h.HostError, match="inside"):
        session.walk({"oid": "1.3.6.1.2.1.2", "after": "1.3.6.1.2.1.1.1.0"})


def test_disconnect_then_get(session, agent):
    connect(session, agent)
    assert session.disconnect() == {}
    with pytest.raises(h.HostError, match="Not connected"):
        session.get({"oids": ["1.3.6.1.2.1.1.1.0"]})


def test_whole_protocol_through_main(agent):
    replies = run_host(
        {"id": 1, "op": "connect", "host": agent["host"], "port": agent["port"], "community": "public"},
        {"id": 2, "op": "walk", "oid": "1.3.6.1.4.1.99999", "limit": 5000},
        {"id": 3, "op": "disconnect"},
    )
    assert [r["ok"] for r in replies] == [True, True, True]
    assert len(replies[1]["result"]["varbinds"]) == 1300

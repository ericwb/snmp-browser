#!/usr/bin/env python3
"""Native messaging host for the SNMP Browser extension (Chrome and Firefox).

Browser extensions cannot send UDP datagrams, so this small helper speaks
SNMP on the extension's behalf. It reads length-prefixed JSON requests on
stdin and writes length-prefixed JSON responses on stdout, as described in
https://developer.chrome.com/docs/extensions/develop/concepts/native-messaging
and https://developer.mozilla.org/docs/Mozilla/Add-ons/WebExtensions/Native_messaging

Each browser tab that connects gets its own host process, so one process
talks to at most one agent.

The host is read-only: it sends GET, GETNEXT and GETBULK requests. It never
sends SET requests, so it cannot change a device's configuration.
"""

import asyncio
import ipaddress
import json
import socket
import struct
import sys
import traceback

import pysnmp
from pysnmp.hlapi.v3arch import asyncio as hlapi
from pysnmp.proto import rfc1902, rfc1905

# Release version. The source tree always says 0.0.0 (a development build);
# scripts/package.sh replaces it with the release tag's version.
__version__ = "0.0.0"

# Oldest Python release still supported upstream (3.10 went end-of-life on
# 2026-10-01); keep in step with MIN_MINOR in install.sh / install.ps1.
MIN_PYTHON = (3, 11)

PROTOCOL_VERSION = 1
# Chrome rejects host->extension messages over 1 MB; stay well under it.
MAX_MESSAGE = 768 * 1024
DEFAULT_PAGE = 500
MAX_PAGE = 5000

SYSTEM_OID = "1.3.6.1.2.1.1"
SNMP_ENGINE_OID = "1.3.6.1.6.3.10.2.1"

# ---------------------------------------------------------------------------
# Native messaging framing
# ---------------------------------------------------------------------------


def read_message(stream):
    raw_len = stream.read(4)
    if len(raw_len) < 4:
        return None
    (length,) = struct.unpack("@I", raw_len)
    data = stream.read(length)
    if len(data) < length:
        return None
    return json.loads(data.decode("utf-8"))


def _write_raw(stream, obj):
    data = json.dumps(obj, separators=(",", ":")).encode("utf-8")
    stream.write(struct.pack("@I", len(data)))
    stream.write(data)
    stream.flush()


def write_message(stream, obj):
    """Write a message, splitting it into chunks if it is too big for Chrome."""
    text = json.dumps(obj, separators=(",", ":"))
    if len(text.encode("utf-8")) <= MAX_MESSAGE:
        _write_raw(stream, obj)
        return
    # Chunk on characters; 4 bytes per char worst case keeps each chunk legal.
    step = MAX_MESSAGE // 4
    parts = [text[i : i + step] for i in range(0, len(text), step)]
    for index, part in enumerate(parts):
        _write_raw(
            stream,
            {"id": obj.get("id"), "chunk": index, "of": len(parts), "data": part},
        )


# ---------------------------------------------------------------------------
# Values
# ---------------------------------------------------------------------------


class HostError(Exception):
    """An error whose message is shown to the user as-is."""


def parse_oid(text):
    """Parse a numeric OID ("1.3.6.1", ".1.3.6.1"); return a tuple of ints."""
    text = (text or "").strip().lstrip(".")
    if not text:
        raise HostError("An OID is required.")
    try:
        parts = tuple(int(p) for p in text.split("."))
    except ValueError:
        raise HostError("Not a numeric OID: %s" % text) from None
    if any(p < 0 or p > 0xFFFFFFFF for p in parts) or len(parts) > 128:
        raise HostError("Not a valid OID: %s" % text)
    return parts


def oid_str(oid):
    return ".".join(str(p) for p in oid)


def _printable(data):
    """Return the text if `data` is printable UTF-8, else None."""
    try:
        text = data.decode("utf-8")
    except UnicodeDecodeError:
        return None
    # Allow a trailing NUL, which many agents append to C strings.
    stripped = text[:-1] if text.endswith("\x00") else text
    if all(ch.isprintable() or ch in "\r\n\t" for ch in stripped):
        return stripped
    return None


# Order matters: subclasses before their bases (Counter32/Gauge32/TimeTicks
# all derive from Integer in pyasn1 terms; IpAddress and Opaque from
# OctetString).
_TYPES = [
    (rfc1902.Counter64, "Counter64"),
    (rfc1902.Counter32, "Counter32"),
    (rfc1902.Gauge32, "Gauge32"),
    (rfc1902.TimeTicks, "TimeTicks"),
    (rfc1902.Unsigned32, "Unsigned32"),
    (rfc1902.Integer32, "Integer32"),
    (rfc1902.Integer, "Integer32"),
    (rfc1902.IpAddress, "IpAddress"),
    (rfc1902.Opaque, "Opaque"),
    (rfc1902.Bits, "Bits"),
    (rfc1902.OctetString, "OctetString"),
    (rfc1902.ObjectIdentifier, "ObjectIdentifier"),
]

_EXCEPTIONS = [
    (rfc1905.NoSuchObject, "noSuchObject"),
    (rfc1905.NoSuchInstance, "noSuchInstance"),
    (rfc1905.EndOfMibView, "endOfMibView"),
]


def encode_value(value):
    """Encode one SNMP value as {"type", "value"[, "hex"]} for JSON.

    Numbers are sent as strings so Counter64 keeps its precision in JS.
    OCTET STRINGs always carry "hex"; "value" holds the text when the bytes
    are printable UTF-8 and is null otherwise.
    """
    for cls, name in _EXCEPTIONS:
        if isinstance(value, cls):
            return {"type": name, "value": None}
    if value is None or isinstance(value, rfc1902.Null) or not value.isValue:
        return {"type": "Null", "value": None}
    for cls, name in _TYPES:
        if isinstance(value, cls):
            break
    else:
        name = type(value).__name__
    if name == "IpAddress":
        raw = bytes(value.asOctets())
        try:
            return {"type": name, "value": str(ipaddress.IPv4Address(raw))}
        except ValueError:
            return {"type": name, "value": None, "hex": raw.hex()}
    if name in ("OctetString", "Opaque", "Bits"):
        raw = bytes(value.asOctets())
        return {"type": name, "value": _printable(raw), "hex": raw.hex()}
    if name == "ObjectIdentifier":
        return {"type": name, "value": oid_str(value.asTuple())}
    return {"type": name, "value": str(int(value))}


def encode_varbind(oid, value):
    out = {"oid": oid_str(tuple(oid))}
    out.update(encode_value(value))
    return out


# ---------------------------------------------------------------------------
# SNMP session
# ---------------------------------------------------------------------------

AUTH_PROTOCOLS = {
    "none": hlapi.usmNoAuthProtocol,
    "MD5": hlapi.usmHMACMD5AuthProtocol,
    "SHA": hlapi.usmHMACSHAAuthProtocol,
    "SHA224": hlapi.usmHMAC128SHA224AuthProtocol,
    "SHA256": hlapi.usmHMAC192SHA256AuthProtocol,
    "SHA384": hlapi.usmHMAC256SHA384AuthProtocol,
    "SHA512": hlapi.usmHMAC384SHA512AuthProtocol,
}

# AES-192/256 come in two key-localization flavours: the Blumenthal draft
# (net-snmp's AES192/AES256) and the Reeder draft used by Cisco (net-snmp's
# AES192C/AES256C).
PRIV_PROTOCOLS = {
    "none": hlapi.usmNoPrivProtocol,
    "DES": hlapi.usmDESPrivProtocol,
    "3DES": hlapi.usm3DESEDEPrivProtocol,
    "AES": hlapi.usmAesCfb128Protocol,
    "AES192": hlapi.usmAesBlumenthalCfb192Protocol,
    "AES256": hlapi.usmAesBlumenthalCfb256Protocol,
    "AES192C": hlapi.usmAesCfb192Protocol,
    "AES256C": hlapi.usmAesCfb256Protocol,
}

SECURITY_LEVELS = ("noAuthNoPriv", "authNoPriv", "authPriv")

# Agent error-status names (RFC 3416), indexed by error-status value.
ERROR_STATUS = [
    "noError", "tooBig", "noSuchName", "badValue", "readOnly", "genErr", "noAccess",
    "wrongType", "wrongLength", "wrongEncoding", "wrongValue", "noCreation",
    "inconsistentValue", "resourceUnavailable", "commitFailed", "undoFailed",
    "authorizationError", "notWritable", "inconsistentName",
]


def _error_status_name(status):
    try:
        return ERROR_STATUS[int(status)]
    except (IndexError, ValueError, TypeError):
        return str(status)


class Session:
    def __init__(self):
        self.loop = asyncio.new_event_loop()
        self.engine = None
        self.auth = None
        self.target = None
        self.version = None
        self.context = None
        self.label = None

    # -- plumbing ----------------------------------------------------------

    def run(self, coro):
        return self.loop.run_until_complete(coro)

    def _require(self):
        if self.target is None:
            raise HostError("Not connected.")

    def close(self):
        self.disconnect()
        self.loop.close()

    def disconnect(self):
        if self.engine is not None:
            try:
                self.engine.close_dispatcher()
            except Exception:  # pragma: no cover - best effort
                pass
        self.engine = self.auth = self.target = self.version = self.context = self.label = None
        return {}

    # -- connect -----------------------------------------------------------

    @staticmethod
    def _credentials(req):
        version = str(req.get("version") or "2c")
        if version in ("1", "2c"):
            community = req.get("community")
            if community is None or community == "":
                community = "public"
            return version, hlapi.CommunityData(community, mpModel=0 if version == "1" else 1), "community"
        if version != "3":
            raise HostError("Unknown SNMP version: %s" % version)
        user = (req.get("user") or "").strip()
        if not user:
            raise HostError("SNMPv3 needs a user name.")
        level = req.get("securityLevel") or "authPriv"
        if level not in SECURITY_LEVELS:
            raise HostError("Unknown security level: %s" % level)
        auth_name = req.get("authProtocol") or "SHA"
        priv_name = req.get("privProtocol") or "AES"
        if auth_name not in AUTH_PROTOCOLS or auth_name == "none":
            raise HostError("Unknown authentication protocol: %s" % auth_name)
        if priv_name not in PRIV_PROTOCOLS or priv_name == "none":
            raise HostError("Unknown privacy protocol: %s" % priv_name)
        kwargs = {}
        if level in ("authNoPriv", "authPriv"):
            key = req.get("authKey") or ""
            if len(key) < 8:
                raise HostError("The authentication passphrase must be at least 8 characters.")
            kwargs["authKey"] = key
            kwargs["authProtocol"] = AUTH_PROTOCOLS[auth_name]
        if level == "authPriv":
            key = req.get("privKey") or ""
            if len(key) < 8:
                raise HostError("The privacy passphrase must be at least 8 characters.")
            kwargs["privKey"] = key
            kwargs["privProtocol"] = PRIV_PROTOCOLS[priv_name]
        return version, hlapi.UsmUserData(user, **kwargs), user

    async def _make_target(self, host, port, timeout, retries):
        try:
            infos = await self.loop.getaddrinfo(host, port, type=socket.SOCK_DGRAM)
        except socket.gaierror as exc:
            raise HostError("Can't resolve %s: %s" % (host, exc.strerror or exc)) from None
        family, *_, sockaddr = infos[0]
        address = (sockaddr[0], port)
        cls = hlapi.Udp6TransportTarget if family == socket.AF_INET6 else hlapi.UdpTransportTarget
        return await cls.create(address, timeout=timeout, retries=retries), sockaddr[0]

    def connect(self, req):
        host = (req.get("host") or "").strip().strip("[]")
        if not host:
            raise HostError("Enter an agent host name or address.")
        port = int(req.get("port") or 161)
        if not 0 < port < 65536:
            raise HostError("Port must be between 1 and 65535.")
        timeout = float(req.get("timeout") or 2)
        retries = int(req.get("retries") if req.get("retries") not in (None, "") else 1)
        version, auth, label = self._credentials(req)

        self.disconnect()
        self.engine = hlapi.SnmpEngine()
        self.auth = auth
        self.version = version
        self.context = hlapi.ContextData(contextName=(req.get("context") or "").encode())
        try:
            self.target, address = self.run(self._make_target(host, port, timeout, retries))
            # Reading the system group proves the agent answers with these
            # credentials and gives the Device tab something to show.
            system, _, _ = self.run(self._walk(parse_oid(SYSTEM_OID), None, 100))
        except Exception:
            self.disconnect()
            raise
        engine = []
        if version == "3":
            try:
                engine, _, _ = self.run(self._walk(parse_oid(SNMP_ENGINE_OID), None, 10))
            except HostError:
                engine = []
        shown = "[%s]" % host if ":" in host else host
        self.label = "%s:%d" % (shown, port)
        return {
            "server": self.label,
            "address": address,
            "version": version,
            "who": label if version == "3" else None,
            "securityLevel": (req.get("securityLevel") or "authPriv") if version == "3" else None,
            "system": system,
            "engine": engine,
        }

    # -- requests ----------------------------------------------------------

    def _check(self, error_indication, error_status, error_index, varbinds, oids):
        if error_indication:
            text = str(error_indication)
            if "timeout" in text.lower() or "no snmp response" in text.lower():
                hint = (
                    "check the address and port, the community string"
                    if self.version in ("1", "2c")
                    else "check the address and port, the user name and both passphrases"
                )
                raise HostError(
                    "No response from %s: %s. SNMP agents don't answer bad credentials, so %s."
                    % (self.label or "the agent", text, hint)
                )
            raise HostError(text)
        if error_status:
            name = _error_status_name(error_status)
            where = ""
            index = int(error_index or 0)
            if 0 < index <= len(oids):
                where = " at %s" % oids[index - 1]
            raise HostError("The agent returned %s%s." % (name, where))

    def get(self, req):
        self._require()
        oids = [oid_str(parse_oid(o)) for o in (req.get("oids") or [])]
        if not oids:
            raise HostError("Give at least one OID.")
        if len(oids) > 60:
            raise HostError("At most 60 OIDs per GET.")

        async def go():
            return await hlapi.get_cmd(
                self.engine, self.auth, self.target, self.context,
                *[hlapi.ObjectType(hlapi.ObjectIdentity(o)) for o in oids],
                lookupMib=False,
            )

        ei, es, ix, vbs = self.run(go())
        self._check(ei, es, ix, vbs, oids)
        return {"varbinds": [encode_varbind(o, v) for o, v in vbs]}

    def next(self, req):
        self._require()
        oid = oid_str(parse_oid(req.get("oid")))

        async def go():
            return await hlapi.next_cmd(
                self.engine, self.auth, self.target, self.context,
                hlapi.ObjectType(hlapi.ObjectIdentity(oid)),
                lookupMib=False,
            )

        ei, es, ix, vbs = self.run(go())
        if self.version == "1" and es and _error_status_name(es) == "noSuchName":
            return {"varbinds": [{"oid": oid, "type": "endOfMibView", "value": None}]}
        self._check(ei, es, ix, vbs, [oid])
        return {"varbinds": [encode_varbind(o, v) for o, v in vbs]}

    async def _walk(self, root, after, limit, max_repetitions=25):
        """Walk the subtree under `root`, resuming after OID `after`.

        Returns (varbinds, done, last_oid). GETBULK for v2c/v3, GETNEXT for v1.
        """
        rows = []
        cursor = after or root
        while len(rows) < limit:
            if self.version == "1":
                ei, es, ix, vbs = await hlapi.next_cmd(
                    self.engine, self.auth, self.target, self.context,
                    hlapi.ObjectType(hlapi.ObjectIdentity(oid_str(cursor))),
                    lookupMib=False,
                )
                if es and _error_status_name(es) == "noSuchName":
                    return rows, True, cursor  # v1 signals the end of the MIB this way
            else:
                ei, es, ix, vbs = await hlapi.bulk_cmd(
                    self.engine, self.auth, self.target, self.context,
                    0, max(1, min(max_repetitions, limit - len(rows))),
                    hlapi.ObjectType(hlapi.ObjectIdentity(oid_str(cursor))),
                    lookupMib=False,
                )
            self._check(ei, es, ix, vbs, [oid_str(cursor)])
            if not vbs:
                return rows, True, cursor
            for oid, value in vbs:
                oid = tuple(oid)
                if isinstance(value, rfc1905.EndOfMibView) or oid[: len(root)] != root:
                    return rows, True, cursor
                if oid <= cursor:
                    raise HostError(
                        "The agent returned OIDs out of order (%s after %s), so the walk was stopped."
                        % (oid_str(oid), oid_str(cursor))
                    )
                rows.append(encode_varbind(oid, value))
                cursor = oid
                if len(rows) >= limit:
                    break
        return rows, False, cursor

    def walk(self, req):
        self._require()
        root = parse_oid(req.get("oid"))
        after = parse_oid(req["after"]) if req.get("after") else None
        if after is not None and after[: len(root)] != root:
            raise HostError("'after' must be inside the walked subtree.")
        limit = max(1, min(int(req.get("limit") or DEFAULT_PAGE), MAX_PAGE))
        reps = max(1, min(int(req.get("maxRepetitions") or 25), 100))
        rows, done, last = self.run(self._walk(root, after, limit, reps))
        return {"varbinds": rows, "done": done, "after": None if done else oid_str(last)}


# ---------------------------------------------------------------------------
# Dispatch loop
# ---------------------------------------------------------------------------


def handle(session, msg):
    if sys.version_info[:2] < MIN_PYTHON:
        raise HostError(
            "The SNMP helper is running on Python %d.%d, which is end-of-life. Install Python %d.%d "
            "or newer and re-run install.sh." % (sys.version_info[:2] + MIN_PYTHON)
        )
    op = msg.get("op")
    if op == "hello":
        return {
            "version": __version__,
            "protocol": PROTOCOL_VERSION,
            "pysnmp": pysnmp.__version__,
            "python": sys.version.split()[0],
        }
    if op == "connect":
        return session.connect(msg)
    if op == "disconnect":
        return session.disconnect()
    if op == "get":
        return session.get(msg)
    if op == "next":
        return session.next(msg)
    if op == "walk":
        return session.walk(msg)
    raise HostError("Unknown operation: %s" % op)


def main(stdin=None, stdout=None):
    stdin = stdin or sys.stdin.buffer
    stdout = stdout or sys.stdout.buffer
    session = Session()
    while True:
        try:
            msg = read_message(stdin)
        except (ValueError, json.JSONDecodeError) as exc:
            write_message(stdout, {"id": None, "ok": False, "error": "Bad message: %s" % exc})
            continue
        if msg is None:
            break
        mid = msg.get("id")
        try:
            result = handle(session, msg)
            write_message(stdout, {"id": mid, "ok": True, "result": result})
        except HostError as exc:
            write_message(stdout, {"id": mid, "ok": False, "error": str(exc)})
        except (ValueError, TypeError) as exc:
            write_message(stdout, {"id": mid, "ok": False, "error": "Bad request: %s" % exc})
        except Exception as exc:  # keep the host alive on unexpected errors
            traceback.print_exc(file=sys.stderr)
            write_message(stdout, {"id": mid, "ok": False, "error": "Internal error: %s" % exc})
    session.close()


if __name__ == "__main__":
    main()

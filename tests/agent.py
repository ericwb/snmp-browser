"""A throwaway SNMP agent for the tests, built on pysnmp's command responder.

    python tests/agent.py PORT

It listens on 127.0.0.1:PORT and answers:

- SNMPv1 and v2c with community "public"
- SNMPv3 user "authPrivUser" (SHA / AES, passphrases "authpass123" /
  "privpass123") and "authOnlyUser" (SHA256, authNoPriv, "authpass123")

Besides pysnmp's own system and snmpEngine groups it serves a small ifTable
and ifXTable (three interfaces), and 1,300 scalars under
1.3.6.1.4.1.99999.1 to exercise walk paging.

It prints "ready" once the socket is open. It is a test fixture, so it is
not installed with the helper.
"""

import sys

from pysnmp.carrier.asyncio.dgram import udp
from pysnmp.entity import config, engine
from pysnmp.entity.rfc3413 import cmdrsp, context
from pysnmp.proto.api import v2c

COMMUNITY = "public"
V3_USERS = {
    "authPrivUser": ("authPriv", "SHA", "authpass123", "AES", "privpass123"),
    "authOnlyUser": ("authNoPriv", "SHA256", "authpass123", None, None),
}
BULK_BASE = (1, 3, 6, 1, 4, 1, 99999, 1)
BULK_COUNT = 1300

IF_ENTRY = (1, 3, 6, 1, 2, 1, 2, 2, 1)
IFX_ENTRY = (1, 3, 6, 1, 2, 1, 31, 1, 1, 1)
INTERFACES = [
    # index, ifDescr, ifType, ifPhysAddress, ifOperStatus, ifName, ifHCInOctets
    (1, "lo0", 24, b"", 1, "lo0", 12345),
    (2, "eth0", 6, bytes.fromhex("001a2b3c4d5e"), 1, "eth0", 2**40 + 7),
    (3, "eth1", 6, bytes.fromhex("001a2b3c4d5f"), 2, "eth1", 0),
]


def build(port):
    eng = engine.SnmpEngine()
    config.add_transport(
        eng, udp.DOMAIN_NAME, udp.UdpTransport().open_server_mode(("127.0.0.1", port))
    )
    config.add_v1_system(eng, "test-area", COMMUNITY)
    for model in (1, 2):
        config.add_vacm_user(eng, model, "test-area", "noAuthNoPriv", (1, 3, 6), (1, 3, 6))

    auth = {"SHA": config.USM_AUTH_HMAC96_SHA, "SHA256": config.USM_AUTH_HMAC192_SHA256}
    priv = {"AES": config.USM_PRIV_CFB128_AES}
    for user, (level, a, akey, p, pkey) in V3_USERS.items():
        if p:
            config.add_v3_user(eng, user, auth[a], akey, priv[p], pkey)
        else:
            config.add_v3_user(eng, user, auth[a], akey)
        config.add_vacm_user(eng, 3, user, level, (1, 3, 6), (1, 3, 6))

    ctx = context.SnmpContext(eng)
    mib = ctx.get_mib_instrum().get_mib_builder()
    MibScalar, MibScalarInstance = mib.import_symbols("SNMPv2-SMI", "MibScalar", "MibScalarInstance")

    objects = []

    def column(oid, syntax, rows):
        objects.append(MibScalar(oid, syntax))
        for index, value in rows:
            objects.append(MibScalarInstance(oid, (index,), syntax.clone(value)))

    column(IF_ENTRY + (1,), v2c.Integer32(), [(i[0], i[0]) for i in INTERFACES])
    column(IF_ENTRY + (2,), v2c.OctetString(), [(i[0], i[1]) for i in INTERFACES])
    column(IF_ENTRY + (3,), v2c.Integer32(), [(i[0], i[2]) for i in INTERFACES])
    column(IF_ENTRY + (6,), v2c.OctetString(), [(i[0], i[3]) for i in INTERFACES])
    column(IF_ENTRY + (8,), v2c.Integer32(), [(i[0], i[4]) for i in INTERFACES])
    column(IF_ENTRY + (10,), v2c.Counter32(), [(i[0], 1000 * i[0]) for i in INTERFACES])
    column(IFX_ENTRY + (1,), v2c.OctetString(), [(i[0], i[5]) for i in INTERFACES])
    column(IFX_ENTRY + (6,), v2c.Counter64(), [(i[0], i[6]) for i in INTERFACES])

    for n in range(1, BULK_COUNT + 1):
        objects.append(MibScalar(BULK_BASE + (n,), v2c.Integer32()))
        objects.append(MibScalarInstance(BULK_BASE + (n,), (0,), v2c.Integer32(n)))

    mib.export_symbols("__TEST-AGENT", *objects)

    cmdrsp.GetCommandResponder(eng, ctx)
    cmdrsp.NextCommandResponder(eng, ctx)
    cmdrsp.BulkCommandResponder(eng, ctx)
    return eng


def main():
    eng = build(int(sys.argv[1]))
    print("ready", flush=True)
    eng.open_dispatcher()


if __name__ == "__main__":
    main()

"""Tests the installed guard and its baked staging table; runs in checks.staging-load-vm."""

import contextlib
import io
import socket
import subprocess
import unittest
from unittest import mock

import guard

# Part A of the staging plan; listed here independently of the generated table.
STAGING = {
    "staging-1": "10.0.3.119",
    "staging-2": "10.0.1.10",
    "staging-3": "10.0.0.200",
    "staging-4": "10.0.3.204",
    "staging-load": "10.0.3.79",
    "staging-build": "10.0.0.33",
    "staging-5": "10.0.3.64",
    "staging-build2": "10.0.2.102",
}
# The staging SIP edge's virtual address (decision D5).
VIRTUAL = "10.0.0.154"

PRODUCTION = [
    "10.0.2.160", "10.0.2.229", "10.0.3.224", "10.0.0.78", "10.0.1.153", "10.0.0.100",
    "130.245.136.47", "130.245.136.193",
    "cluster-1", "cluster-2", "cluster-3", "cluster-4", "runner",
    "cattle-not-pets.cse356.compas.cs.stonybrook.edu",
]

# Other spellings of production addresses, and staging names dressed up to reach elsewhere.
BYPASSES = [
    "10.0.9.9", "10.0.0.1", "10.0.255.255", "127.0.0.1", "0.0.0.0", "localhost", "",
    # Neighbors of staging addresses that share production's subnets.
    "10.0.2.10", "10.0.2.103", "10.0.2.1020", "10.0.2.102.", "10.0.2.102/24", "10.0.3.65",
    "10.0.3.640", "10.0.2.16", "10.0.2.1600", "staging-50", "staging-build3", "staging-build20",
    "10.0.0.153", "10.0.0.155", "10.0.0.15", "10.0.0.1540", "10.0.0.154.", "10.0.0.154:5060",
    "::ffff:10.0.0.154", "10.0.000.154", "167772314",
    "10.0.002.160", "010.0.2.229", "10.0.3.224.", "::ffff:10.0.2.160", "167772832",
    # Alternative IPv4 spellings that inet_aton or a resolver would map to 10.0.0.100.
    "10.0.000.100", "010.000.000.100", "10.0.0.0100", "10.100", "10.0.100", "167772260",
    "0x0a000064", "0xa.0.0.0x64", "012.0.0.0144", "10.0.0.100.",
    # IPv6 forms.
    "::ffff:10.0.0.100", "[::ffff:10.0.0.100]", "::ffff:a00:64", "::10.0.0.100",
    "64:ff9b::10.0.0.100", "::ffff:10.0.3.204", "[10.0.3.204]",
    # Case, trailing dots, whitespace, control and look-alike characters.
    "STAGING-4", "Staging-4", "PBX-STAGING.TEST", "staging-4.", "pbx-staging.test.",
    " staging-4", "staging-4 ", "staging-4\n", "\tstaging-4", "10.0.3.204\n", "10.0.3.204\x00",
    "staging-4\x00.cluster-1", "staging-4\u200b", "\u0455taging-4", "\uff11\uff10.0.3.204",
    # Ports, paths, URLs and userinfo.
    "10.0.3.204:5060", "staging-4:22", "10.0.3.204/16", "sip:10.0.3.204", "sip:staging-4",
    "https://pbx-staging.test", "https://pbx-staging.test@10.0.0.100/",
    "http://10.0.0.100#@staging-4", "staging-4@10.0.0.100", "root@staging-4",
    "pbx-staging.test@cluster-1",
    # Several targets in one, globs, and shell or SSH syntax.
    "staging-4 10.0.0.100", "staging-4,10.0.0.100", "staging-1;cluster-1",
    "staging-4$(cluster-1)", "staging-*", "*", "staging-", "staging-6", "-oProxyCommand=x",
    # Names a resolver could send anywhere.
    "staging-4.cse356.compas.cs.stonybrook.edu", "staging-4.localdomain",
    "pbx-staging.test.nip.io", "10.0.0.100.nip.io", "cluster-1.staging", "staging-4.local",
]


class LyingString(str):
    def __eq__(self, other):
        return True

    def __hash__(self):
        return hash("staging-4")


def guarded(target):
    """The exit code if the guard refuses target, else the address it returns; and its stderr."""
    stderr = io.StringIO()
    with contextlib.redirect_stderr(stderr), mock.patch.object(
        socket, "socket", side_effect=AssertionError("socket opened")
    ), mock.patch.object(socket, "getaddrinfo", side_effect=AssertionError("name resolved")):
        try:
            address = guard.require_staging(target)
        except SystemExit as error:
            return error.code, stderr.getvalue()
    return address, stderr.getvalue()


class Guard(unittest.TestCase):
    def test_refuses_production(self):
        for target in PRODUCTION:
            with self.subTest(target=target):
                self.assertEqual(
                    guarded(target), (2, f"refusing: {target} is not a staging address\n"))

    def test_refuses_bypasses(self):
        for target in BYPASSES:
            with self.subTest(target=target):
                self.assertEqual(guarded(target)[0], 2)

    def test_refuses_non_strings(self):
        for target in [None, 1, b"staging-4", LyingString("cluster-1"), ["staging-4"]]:
            with self.subTest(target=target):
                self.assertEqual(guarded(target)[0], 2)

    def test_accepts_staging(self):
        accepted = {**STAGING, **{ip: ip for ip in STAGING.values()}, VIRTUAL: VIRTUAL}
        for target, address in accepted.items():
            with self.subTest(target=target):
                self.assertEqual(guarded(target), (address, ""))
        self.assertIn(guarded("pbx-staging.test")[0], [*STAGING.values(), VIRTUAL])

    def test_table_holds_only_staging(self):
        # Every accepted target maps to a staging node or the staging VIP, so no name leads elsewhere.
        self.assertEqual(guard.HOSTS[VIRTUAL], VIRTUAL)
        self.assertEqual(set(guard.HOSTS) - {"pbx-staging.test", VIRTUAL},
                         set(STAGING) | set(STAGING.values()))
        for name, address in STAGING.items():
            self.assertEqual(guard.HOSTS[name], address)
            self.assertEqual(guard.HOSTS[address], address)
        self.assertIn(guard.HOSTS["pbx-staging.test"], [*STAGING.values(), VIRTUAL])

    def test_command(self):
        self.assertEqual(subprocess.run(["pbx-staging-guard", "staging-4", "10.0.3.119"]).returncode, 0)
        for argv in [["staging-4", "10.0.0.100"], ["10.0.0.100", "staging-4"], []]:
            with self.subTest(argv=argv):
                result = subprocess.run(["pbx-staging-guard", *argv], capture_output=True, text=True)
                self.assertEqual(result.returncode, 2)
                if argv:
                    self.assertEqual(result.stderr, "refusing: 10.0.0.100 is not a staging address\n")


if __name__ == "__main__":
    unittest.main(verbosity=2)

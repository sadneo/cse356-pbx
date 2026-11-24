"""Refuse any target outside staging before a script opens a socket.

staging-hosts.json, generated at build time from the staging environment in
flake/nixos/default.nix, maps each accepted target (node name, node IP, the SIP realm, and
the edge address) to its IP. Targets must match a key exactly; nothing is normalized or
resolved, so spellings such as 10.0.000.100, trailing dots, or URLs are refused.

require_staging returns the target's baked IP. Connect to that address and never re-resolve the
name, since DNS or an SSH config could send the name elsewhere.
"""

import json
import pathlib
import sys

HOSTS = json.loads(pathlib.Path(__file__).resolve().with_name("staging-hosts.json").read_text())


def require_staging(target):
    if type(target) is not str or target not in HOSTS:
        print(f"refusing: {target} is not a staging address", file=sys.stderr)
        raise SystemExit(2)
    return HOSTS[target]


if __name__ == "__main__":
    if len(sys.argv) < 2:
        print("usage: pbx-staging-guard <target>...", file=sys.stderr)
        raise SystemExit(2)
    for argument in sys.argv[1:]:
        require_staging(argument)

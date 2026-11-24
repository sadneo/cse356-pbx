"""Print a SIPp injection file (-inf) of the users fixtures.sql creates."""

import argparse

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument("count", type=int, help="users, as in fixtures.sql")
args = parser.parse_args()
if args.count < 1:
    parser.error("count must be at least 1")

print("SEQUENTIAL")
for i in range(1, args.count + 1):
    print(f"load_{i:04d};staging-load-password;{1000 + i}")

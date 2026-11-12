import argparse
import subprocess
import tempfile
from xml.dom import minidom

parser = argparse.ArgumentParser()
parser.add_argument("address")
parser.add_argument("scenario")
parser.add_argument("username")
parser.add_argument("password")
parser.add_argument("--expected", default="200")
parser.add_argument("--aor")
parser.add_argument("--from-user")
parser.add_argument("--transport", default="u1")
parser.add_argument("--certificate")
parser.add_argument("--key")
parser.add_argument("--local-port")
args = parser.parse_args()

scenario = minidom.parse(args.scenario)
scenario.getElementsByTagName("recv")[-1].setAttribute("response", args.expected)
with tempfile.NamedTemporaryFile(suffix=".xml") as file:
    file.write(scenario.toxml(encoding="UTF-8"))
    file.flush()
    port = 5061 if args.transport == "l1" else 5060
    command = [
        "sipp", f"{args.address}:{port}", "-sf", file.name,
        "-s", args.username, "-au", args.username, "-ap", args.password,
        "-key", "from_user", args.from_user or args.username,
        "-key", "aor_user", args.aor or args.username,
        "-t", args.transport, "-m", "1", "-l", "1", "-timeout", "10s", "-nostdin",
    ]
    if args.certificate:
        command += ["-tls_cert", args.certificate, "-tls_key", args.key]
    if args.local_port:
        command += ["-p", args.local_port]
    subprocess.run(command, check=True, timeout=15)

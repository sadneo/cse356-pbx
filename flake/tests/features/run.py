"""Places one call through Kamailio to a feature and checks the routed extension answers with audio."""

import argparse
import pathlib
import subprocess
import tempfile

parser = argparse.ArgumentParser()
parser.add_argument("address")
parser.add_argument("register_script")
parser.add_argument("register_scenario")
parser.add_argument("caller_scenario")
parser.add_argument("callee_scenario")
parser.add_argument("busy_scenario")
parser.add_argument("target")
parser.add_argument("--busy", help="Register this user and answer its call with 486")
args = parser.parse_args()


def register(user, port):
    subprocess.run(
        ["python3", args.register_script, args.address, args.register_scenario, user,
         "vm-phone-password", "--local-port", str(port)],
        check=True, timeout=20,
    )


def answer(scenario, user, port, media_port, directory):
    return subprocess.Popen(
        ["sipp", f"{args.address}:5060", "-sf", scenario, "-s", user, "-p", str(port),
         "-mp", str(media_port), "-rtp_echo", "-m", "1", "-l", "1",
         # The direct-call suite covers forged BYEs; feature legs carry FreeSWITCH's tags.
         "-key", "attack_script", "/dev/null", "-timeout", "25s", "-nostdin"],
        cwd=directory,
    )


receivers = []
with tempfile.TemporaryDirectory() as directory:
    try:
        register("phone_a", 6000)
        receivers.append(answer(args.callee_scenario, "phone_a", 6000, 8100, directory))
        if args.busy:
            register(args.busy, 6002)
            receivers.append(answer(args.busy_scenario, args.busy, 6002, 8200, directory))
        result = subprocess.run(
            ["sipp", f"{args.address}:5060", "-sf", args.caller_scenario, "-s", args.target,
             "-au", "caller_a", "-ap", "vm-phone-password", "-key", "from_user", "caller_a",
             "-p", "7000", "-mp", "8000", "-m", "1", "-l", "1", "-timeout", "25s", "-nostdin",
             "-audiotolerance", "0.1", "-rtpcheck_debug", "-trace_err", "-trace_msg"],
            timeout=35, cwd=directory,
        )
        if result.returncode != 0:
            for log in pathlib.Path(directory).glob("*errors.log"):
                print(log.read_text()[-3000:])
            for log in pathlib.Path(directory).glob("*messages.log"):
                print(log.read_text()[-6000:])
            for log in pathlib.Path(directory).glob("debugafile"):
                print("\n".join(log.read_text().splitlines()[-8:]))
        assert result.returncode == 0, f"Caller scenario failed: {result.returncode}"
        for receiver in receivers:
            assert receiver.wait(timeout=15) == 0, "Callee scenario failed"
    finally:
        for receiver in receivers:
            if receiver.poll() is None:
                receiver.terminate()
                receiver.wait(timeout=5)

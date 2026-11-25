"""Places one call through Kamailio to a feature and checks the routed extension answers with audio.

With --no-callee, FreeSWITCH itself answers (voicemail), so no extension registers and the caller
scenario does not check echoed audio."""

import argparse
import pathlib
import shutil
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
parser.add_argument("--no-callee", action="store_true", help="No extension answers")
parser.add_argument("--source", help="Local address the caller sends from")
parser.add_argument("--ringing", help="Also register phone_a from a second phone running this scenario")
parser.add_argument("--vendor", help="Answer as the PSTN vendor with this scenario instead of phone_a")
parser.add_argument("--vendor-source", help="Local address the vendor answers from")
parser.add_argument("--vendor-bye", help="The vendor hangs up with this script; the caller waits for its BYE")
parser.add_argument("--did-refresh", nargs=2, metavar=("SCRIPT", "SOURCE"),
                    help="The DID caller refreshes its session with this script from SOURCE")
parser.add_argument("--transfer", help="phone_a answers with this scenario and transfers to phone_c")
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
    # Three seconds of a loud 8 kHz PCMU square wave for scenarios that stream a file. SIPp looks
    # for stream files next to the scenario, so both live in the working directory.
    pathlib.Path(directory, "tone.ulaw").write_bytes(bytes([0x00] * 8 + [0x80] * 8) * 1500)
    caller = shutil.copy(args.caller_scenario, directory)
    if args.vendor_bye:
        # The caller still streams its audio for 3 seconds, then waits for the vendor's BYE.
        text = pathlib.Path(caller).read_text()
        pause = '<pause milliseconds="3000"/>'
        pathlib.Path(caller).write_text(text[:text.rindex(pause) + len(pause)] + """
  <recv request="BYE" timeout="10000"/>
  <send><![CDATA[
    SIP/2.0 200 OK
    [last_Via:]
    [last_From:]
    [last_To:]
    [last_Call-ID:]
    [last_CSeq:]
    Content-Length: 0

  ]]></send>
</scenario>
""")
    try:
        callee = args.callee_scenario
        if args.ringing:
            register("phone_a", 6004)
            receivers.append(answer(args.ringing, "phone_a", 6004, 8300, directory))
            # Real phones ring before one is answered, so the other phone's 180 arrives first.
            callee = pathlib.Path(directory, "slow-callee.xml")
            callee.write_text(pathlib.Path(args.callee_scenario).read_text().replace(
                '<Reference variables="1,2"/>', '<Reference variables="1,2"/><pause milliseconds="1000"/>'))
        if args.transfer:
            register("phone_a", 6000)
            receivers.append(answer(args.transfer, "phone_a", 6000, 8100, directory))
            register("phone_c", 6002)
            receivers.append(answer(args.callee_scenario, "phone_c", 6002, 8200, directory))
        elif args.vendor:
            receivers.append(subprocess.Popen(
                ["sipp", f"{args.address}:5060", "-sf", args.vendor, "-p", "6000", "-mp", "8100",
                 "-rtp_echo", "-m", "1", "-timeout", "25s", "-nostdin",
                 *(["-i", args.vendor_source] if args.vendor_source else []),
                 *(["-key", "vendor_bye", args.vendor_bye] if args.vendor_bye else [])],
                cwd=directory,
            ))
        elif not args.no_callee:
            register("phone_a", 6000)
            receivers.append(answer(callee, "phone_a", 6000, 8100, directory))
        if args.busy:
            register(args.busy, 6002)
            receivers.append(answer(args.busy_scenario, args.busy, 6002, 8200, directory))
        result = subprocess.run(
            ["sipp", f"{args.address}:5060", "-sf", caller, "-s", args.target,
             "-au", "caller_a", "-ap", "vm-phone-password", "-key", "from_user", "caller_a",
             "-p", "7000", "-mp", "8000", "-m", "1", "-l", "1", "-timeout", "25s", "-nostdin",
             *(["-i", args.source] if args.source else []),
             *(["-key", "did_refresh", args.did_refresh[0], "-key", "refresh_source", args.did_refresh[1]]
               if args.did_refresh else []),
             *([] if args.no_callee else ["-audiotolerance", "0.5", "-rtpcheck_debug"]),
             "-trace_err", "-trace_msg"],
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
        if args.vendor_bye:
            assert pathlib.Path(directory, "vendor-bye-passed").exists(), "Vendor BYE failed"
        if args.did_refresh:
            assert pathlib.Path(directory, "did-refresh-passed").exists(), "DID session refresh failed"
    finally:
        for receiver in receivers:
            if receiver.poll() is None:
                receiver.terminate()
                receiver.wait(timeout=5)

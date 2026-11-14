"""Transfers caller_a's call away from phone_a (101) and checks the transferred call's audio.

blind: phone_a holds, resumes, and transfers the call to --target.
attended: phone_a first calls --target, then transfers the call to replace that call.
refused: like blind, but --target belongs to another business, so the transferred call fails.
freeswitch: caller_a dials --dial, which reaches phone_a through FreeSWITCH; FreeSWITCH follows
the transfer itself.

In the direct modes caller_a is two SIPp processes: transferee.xml keeps the original call and
reports the transfer, and a copy of caller.xml places the transferred call."""

import argparse
import pathlib
import re
import subprocess
import tempfile
import time
import urllib.parse

parser = argparse.ArgumentParser()
parser.add_argument("address")
parser.add_argument("scenarios")
parser.add_argument("register_script")
parser.add_argument("register_scenario")
parser.add_argument("mode", choices=["blind", "attended", "refused", "freeswitch"])
parser.add_argument("--target", default="104", help="Extension number the call goes to")
parser.add_argument("--target-user", default="phone_c", help="SIP user of --target")
parser.add_argument("--dial", default="101", help="Number caller_a dials to reach phone_a")
args = parser.parse_args()
scenarios = pathlib.Path(args.scenarios)
password = "vm-phone-password"
answered = args.mode != "refused"


def register(user, port):
    subprocess.run(
        ["python3", args.register_script, args.address, args.register_scenario, user, password,
         "--local-port", str(port)],
        check=True, timeout=20,
    )


def sipp(directory, scenario, service, port, media_port, *extra, calls=1):
    return subprocess.Popen(
        ["sipp", f"{args.address}:5060", "-sf", str(scenario), "-s", service, "-p", str(port),
         "-mp", str(media_port), "-m", str(calls), "-l", str(calls), "-timeout", "30s", "-nostdin",
         "-trace_err", *extra],
        cwd=directory,
    )


def caller(*extra):
    return ["-au", "caller_a", "-ap", password, "-key", "from_user", "caller_a", *extra]


# A scenario's file appears once the SIPp process running it has reached that point.
def wait_for(path, process):
    deadline = time.monotonic() + 20
    while not path.exists():
        assert process.poll() is None, f"{path.name} was never written"
        assert time.monotonic() < deadline, f"Timed out waiting for {path.name}"
        time.sleep(0.1)
    return path.read_text().strip()


def write(directory, name, text):
    path = pathlib.Path(directory) / name
    path.write_text(text)
    return path


processes = []
with tempfile.TemporaryDirectory() as directory:
    try:
        register("phone_a", 6000)
        if answered:
            register(args.target_user, 6002)
            # Answers the consultation call too in attended mode.
            processes.append(sipp(
                directory, scenarios / "callee.xml", args.target_user, 6002, 8100,
                "-rtp_echo", "-key", "attack_script", "/dev/null",
                calls=2 if args.mode == "attended" else 1,
            ))

        refer_to = f"<sip:{args.target}@pbx.test>"
        if args.mode == "attended":
            consult = sipp(
                directory, scenarios / "consult.xml", args.target, 7006, 8500,
                "-au", "phone_a", "-ap", password, "-key", "from_user", "phone_a",
            )
            processes.append(consult)
            # Like many desk phones, address the target by the contact it answered from.
            contact, call_id, to_tag, from_tag = wait_for(pathlib.Path(directory, "consulted"), consult).split()
            replaces = urllib.parse.quote(f"{call_id};to-tag={to_tag};from-tag={from_tag}", safe="")
            refer_to = f"<{contact}?Replaces={replaces}>"

        transferor = (scenarios / "transferor.xml").read_text()
        if args.mode == "freeswitch":
            transferor = re.sub(r"<!-- hold -->.*<!-- /hold -->", "", transferor, flags=re.S)
        transferor = (transferor.replace("[refer_to]", refer_to)
                      .replace("[hold]", "inactive" if args.mode == "attended" else "sendonly")
                      .replace("[result]", "200" if answered else "404"))
        processes.append(sipp(directory, write(directory, "transferor.xml", transferor), "phone_a", 6000, 8300))

        call = (scenarios / "caller.xml").read_text()
        if args.mode == "freeswitch":
            # The caller keeps its call with FreeSWITCH; it talks once the target has answered.
            call = call.replace("<nop>", '<pause milliseconds="3000"/>\n  <nop>', 1)
            transferred = sipp(directory, write(directory, "caller.xml", call), args.dial, 7000, 8000,
                          *caller("-audiotolerance", "0.5", "-rtpcheck_debug"))
        else:
            transferee = (scenarios / "transferee.xml").read_text().replace(
                "[result]", "200 OK" if answered else "404 Not Found")
            transferee_process = sipp(directory, write(directory, "transferee.xml", transferee),
                                      args.dial, 7010, 8400, *caller())
            processes.append(transferee_process)
            referred = wait_for(pathlib.Path(directory, "referred"), transferee_process)
            assert referred == refer_to, f"Refer-To changed in transit: {referred}"
            uri, _, headers = referred.strip("<>").partition("?")
            call = re.sub(r"(INVITE|ACK) sip:\[service\]@pbx\.test SIP/2\.0", rf"\1 {uri} SIP/2.0", call)
            if headers:
                replaces = urllib.parse.unquote(headers.removeprefix("Replaces="))
                call = call.replace("    [authentication]\n", f"    [authentication]\n    Replaces: {replaces}\n")
                call = call.replace("    CSeq: 1 INVITE\n", f"    CSeq: 1 INVITE\n    Replaces: {replaces}\n")
            if not answered:
                challenge_ack = re.search(r"<send><!\[CDATA\[\s*ACK .*?</send>", call, re.S).group(0)
                call = (call[:call.index('<recv response="200"')]
                        + '<recv response="404" timeout="5000"/>\n'
                        + challenge_ack.replace("CSeq: 1 ACK", "CSeq: 2 ACK") + "\n</scenario>\n")
            checks = ["-audiotolerance", "0.5", "-rtpcheck_debug"] if answered else []
            transferred = sipp(directory, write(directory, "caller.xml", call), args.target, 7004, 8000,
                          *caller(*checks))
        assert transferred.wait(timeout=40) == 0, "Transferred call failed"
        for process in processes:
            assert process.wait(timeout=30) == 0, f"{process.args[3]} failed"
    except BaseException:
        for log in pathlib.Path(directory).glob("*errors.log"):
            print(log.name, log.read_text()[-3000:])
        for log in pathlib.Path(directory).glob("debugafile"):
            print("\n".join(log.read_text().splitlines()[-8:]))
        raise
    finally:
        for process in processes:
            if process.poll() is None:
                process.terminate()
                process.wait(timeout=5)

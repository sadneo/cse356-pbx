"""Calls 101 from 102 with one codec on each side and checks that each side hears the other's tone."""

import argparse
import pathlib
import subprocess
import tempfile
import time

import audio

parser = argparse.ArgumentParser()
parser.add_argument("address")
parser.add_argument("register_script")
parser.add_argument("register_scenario")
parser.add_argument("scenarios")
parser.add_argument("caller_codec")
parser.add_argument("callee_codec")
parser.add_argument("--hold", action="store_true", help="hold and resume midway through the call")
args = parser.parse_args()

CALLER_TONE, CALLEE_TONE = 600, 1400
CALLER_MEDIA, CALLEE_MEDIA = 8000, 8100
# Holding pauses neither SIPp sender, so a held call still delivers most of a longer tone.
seconds, minimum = (12, 8) if args.hold else (4, 2)


def scenario(name: str, directory: pathlib.Path, pcap: pathlib.Path, codec: str) -> pathlib.Path:
    text = (pathlib.Path(args.scenarios) / f"{name}.xml").read_text()
    hold = (pathlib.Path(args.scenarios) / f"{name}-hold.xml").read_text() if args.hold else ""
    spec = audio.CODECS[codec]
    text = (text.replace("<!-- hold -->", hold)
            .replace("@MEDIA@", audio.sdp_media(codec))
            .replace("@HELD@", audio.sdp_media(codec, "sendonly"))
            .replace("@HELD_ANSWER@", audio.sdp_media(codec, "recvonly"))
            .replace("@PCAP@", str(pcap))
            .replace("@OFFERED@", f"a=rtpmap:{spec.pt} {spec.rtpmap}")
            .replace("@SECONDS@", str(seconds * 1000)))
    path = directory / f"{name}.xml"
    path.write_text(text)
    return path


def capture(path: pathlib.Path, port: int) -> subprocess.Popen:
    process = subprocess.Popen(
        ["tcpdump", "-i", "any", "-U", "-w", str(path), "udp", "dst", "port", str(port)],
        stderr=subprocess.PIPE, text=True,
    )
    # tcpdump reports "listening on ..." once it captures, possibly after warnings.
    lines = [process.stderr.readline()]
    while "listening" not in lines[-1]:
        assert lines[-1] and len(lines) < 5, lines
        lines.append(process.stderr.readline())
    return process


with tempfile.TemporaryDirectory() as name:
    directory = pathlib.Path(name)
    processes = []
    try:
        subprocess.run([
            "python3", args.register_script, args.address, args.register_scenario,
            "phone_a", "vm-phone-password", "--local-port", "6000",
        ], check=True, timeout=20)
        pcaps = {}
        for side, codec, tone in [("caller", args.caller_codec, CALLER_TONE),
                                  ("callee", args.callee_codec, CALLEE_TONE)]:
            pcaps[side] = directory / f"{side}-tone.pcap"
            audio.write_pcap(str(pcaps[side]), codec, audio.encode(codec, audio.tone(tone, seconds)))
        captures = {side: directory / f"{side}-heard.pcap" for side in ["caller", "callee"]}
        processes.append(capture(captures["caller"], CALLER_MEDIA))
        processes.append(capture(captures["callee"], CALLEE_MEDIA))
        callee = scenario("callee", directory, pcaps["callee"], args.callee_codec)
        caller = scenario("caller", directory, pcaps["caller"], args.caller_codec)
        receiver = subprocess.Popen([
            "sipp", f"{args.address}:5060", "-sf", str(callee), "-s", "phone_a",
            "-p", "6000", "-mp", str(CALLEE_MEDIA), "-m", "1", "-l", "1", "-timeout", "30s", "-nostdin",
        ], cwd=directory)
        processes.append(receiver)
        subprocess.run([
            "sipp", f"{args.address}:5060", "-sf", str(caller), "-s", "101",
            "-au", "caller_a", "-ap", "vm-phone-password", "-key", "from_user", "caller_a",
            "-p", "7000", "-mp", str(CALLER_MEDIA), "-m", "1", "-l", "1", "-timeout", "30s", "-nostdin",
        ], check=True, timeout=40, cwd=directory)
        assert receiver.wait(timeout=10) == 0, "Callee scenario failed"
        time.sleep(1)
        for process in processes[:2]:
            process.terminate()
            process.wait(timeout=5)
        results = [
            audio.check(str(captures["callee"]), CALLEE_MEDIA, args.callee_codec, CALLER_TONE, minimum),
            audio.check(str(captures["caller"]), CALLER_MEDIA, args.caller_codec, CALLEE_TONE, minimum),
        ]
        assert all(results), f"{args.caller_codec} -> {args.callee_codec}: audio check failed"
    finally:
        for process in processes:
            if process.poll() is None:
                process.terminate()
                process.wait(timeout=5)

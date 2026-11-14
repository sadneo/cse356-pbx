"""Leaves a voicemail for 102 from a phone that speaks one codec, playing a 600 Hz tone."""

import argparse
import pathlib
import subprocess
import tempfile

import audio

parser = argparse.ArgumentParser()
parser.add_argument("address")
parser.add_argument("scenario")
parser.add_argument("codec")
args = parser.parse_args()

with tempfile.TemporaryDirectory() as name:
    directory = pathlib.Path(name)
    pcap = directory / "tone.pcap"
    audio.write_pcap(str(pcap), args.codec, audio.encode(args.codec, audio.tone(600, 13)))
    scenario = directory / "deposit.xml"
    scenario.write_text(
        pathlib.Path(args.scenario).read_text()
        .replace("@MEDIA@", audio.sdp_media(args.codec))
        .replace("@PCAP@", str(pcap))
    )
    subprocess.run([
        "sipp", f"{args.address}:5060", "-sf", str(scenario), "-s", "102",
        "-au", "caller_a", "-ap", "vm-phone-password", "-key", "from_user", "caller_a",
        "-p", "7000", "-mp", "8000", "-m", "1", "-l", "1", "-timeout", "25s", "-nostdin",
    ], check=True, timeout=35, cwd=directory)

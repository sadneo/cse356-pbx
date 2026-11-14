"""Test tones in every phone codec: encode to RTP pcaps, decode captures, and find their pitch."""

import ctypes
import struct
import subprocess
import sys
from dataclasses import dataclass

import numpy

RATE = 8000
PCAP_PORT = 4000


@dataclass(frozen=True)
class Codec:
    pt: int
    rtpmap: str
    fmtp: str | None
    ptime_ms: int
    clock: int


CODECS = {
    "PCMU": Codec(0, "PCMU/8000", None, 20, 8000),
    "PCMA": Codec(8, "PCMA/8000", None, 20, 8000),
    "G729": Codec(18, "G729/8000", "annexb=no", 20, 8000),
    "G723": Codec(4, "G723/8000", "bitrate=6.3;annexa=no", 30, 8000),
    "opus": Codec(96, "opus/48000/2", None, 20, 48000),
}

# ffmpeg raw formats and the size of one packet's payload.
FFMPEG = {"PCMU": ("mulaw", 160), "PCMA": ("alaw", 160), "G723": ("g723_1", 24)}


def sdp_media(codec: str, direction: str = "sendrecv") -> str:
    """SDP media lines offering only this codec, indented for SIPp scenarios."""
    spec = CODECS[codec]
    lines = [f"m=audio [media_port] RTP/AVP {spec.pt}", f"a=rtpmap:{spec.pt} {spec.rtpmap}"]
    if spec.fmtp:
        lines.append(f"a=fmtp:{spec.pt} {spec.fmtp}")
    lines += [f"a=ptime:{spec.ptime_ms}", f"a={direction}"]
    return "\n    ".join(lines)


def tone(freq_hz: float, seconds: float) -> bytes:
    t = numpy.arange(int(RATE * seconds)) / RATE
    return (numpy.sin(2 * numpy.pi * freq_hz * t) * 10000).astype("<i2").tobytes()


def ffmpeg(arguments: list[str], data: bytes) -> bytes:
    return subprocess.run(
        ["ffmpeg", "-hide_banner", "-loglevel", "error", *arguments],
        input=data, stdout=subprocess.PIPE, check=True,
    ).stdout


def pcm_input() -> list[str]:
    return ["-f", "s16le", "-ar", str(RATE), "-ac", "1", "-i", "-"]


def pcm_output() -> list[str]:
    return ["-f", "s16le", "-ar", str(RATE), "-ac", "1", "-"]


def frames(pcm: bytes, samples: int) -> list[bytes]:
    size = samples * 2
    return [pcm[i:i + size] for i in range(0, len(pcm) - size + 1, size)]


def bcg729():
    library = ctypes.CDLL("libbcg729.so")
    library.initBcg729EncoderChannel.restype = ctypes.c_void_p
    library.initBcg729DecoderChannel.restype = ctypes.c_void_p
    library.bcg729Encoder.argtypes = [ctypes.c_void_p, ctypes.c_char_p, ctypes.c_char_p,
                                      ctypes.POINTER(ctypes.c_uint8)]
    library.bcg729Decoder.argtypes = [ctypes.c_void_p, ctypes.c_char_p, ctypes.c_uint8, ctypes.c_uint8,
                                      ctypes.c_uint8, ctypes.c_uint8, ctypes.c_char_p]
    return library


def libopus():
    library = ctypes.CDLL("libopus.so")
    library.opus_encoder_create.restype = ctypes.c_void_p
    library.opus_decoder_create.restype = ctypes.c_void_p
    library.opus_encode.argtypes = [ctypes.c_void_p, ctypes.c_char_p, ctypes.c_int, ctypes.c_char_p,
                                    ctypes.c_int32]
    library.opus_decode.argtypes = [ctypes.c_void_p, ctypes.c_char_p, ctypes.c_int32, ctypes.c_char_p,
                                    ctypes.c_int, ctypes.c_int]
    return library


def encode(codec: str, pcm: bytes) -> list[bytes]:
    if codec in FFMPEG:
        name, size = FFMPEG[codec]
        extra = ["-c:a", "g723_1", "-b:a", "6300"] if codec == "G723" else []
        data = ffmpeg([*pcm_input(), *extra, "-f", name, "-"], pcm)
        return [data[i:i + size] for i in range(0, len(data) - size + 1, size)]
    if codec == "G729":
        library = bcg729()
        context = library.initBcg729EncoderChannel(0)
        encoded = []
        for frame in frames(pcm, 80):
            out = ctypes.create_string_buffer(10)
            length = ctypes.c_uint8()
            library.bcg729Encoder(context, frame, out, ctypes.byref(length))
            encoded.append(out.raw[:length.value])
        library.closeBcg729EncoderChannel(ctypes.c_void_p(context))
        return [b"".join(encoded[i:i + 2]) for i in range(0, len(encoded) - 1, 2)]
    if codec == "opus":
        library = libopus()
        error = ctypes.c_int()
        encoder = library.opus_encoder_create(RATE, 1, 2048, ctypes.byref(error))
        assert error.value == 0, error.value
        packets = []
        for frame in frames(pcm, 160):
            out = ctypes.create_string_buffer(4000)
            length = library.opus_encode(encoder, frame, 160, out, 4000)
            assert length > 0, length
            packets.append(out.raw[:length])
        library.opus_encoder_destroy(ctypes.c_void_p(encoder))
        return packets
    raise ValueError(codec)


def decode(codec: str, payloads: list[bytes]) -> bytes:
    if codec in FFMPEG:
        name = FFMPEG[codec][0]
        layout = [] if codec == "G723" else ["-ar", str(RATE), "-ac", "1"]
        return ffmpeg(["-f", name, *layout, "-i", "-", *pcm_output()], b"".join(payloads))
    if codec == "G729":
        library = bcg729()
        context = library.initBcg729DecoderChannel()
        pcm = []
        for payload in payloads:
            # 10-byte speech frames; a trailing 2-byte comfort-noise frame decodes as SID.
            for i in range(0, len(payload), 10):
                frame = payload[i:i + 10]
                out = ctypes.create_string_buffer(160)
                library.bcg729Decoder(context, frame, len(frame), 0, int(len(frame) == 2), 0, out)
                pcm.append(out.raw)
        library.closeBcg729DecoderChannel(ctypes.c_void_p(context))
        return b"".join(pcm)
    if codec == "opus":
        library = libopus()
        error = ctypes.c_int()
        decoder = library.opus_decoder_create(RATE, 1, ctypes.byref(error))
        assert error.value == 0, error.value
        pcm = []
        for payload in payloads:
            out = ctypes.create_string_buffer(5760 * 2)
            samples = library.opus_decode(decoder, payload, len(payload), out, 5760, 0)
            if samples > 0:
                pcm.append(out.raw[:samples * 2])
        library.opus_decoder_destroy(ctypes.c_void_p(decoder))
        return b"".join(pcm)
    raise ValueError(codec)


def dominant_frequency(pcm: bytes) -> float:
    """Strongest frequency after the first 0.5 s, or 0 for silence."""
    signal = numpy.frombuffer(pcm, dtype="<i2").astype(float)[RATE // 2:]
    if len(signal) == 0 or numpy.sqrt(numpy.mean(signal ** 2)) < 300:
        return 0.0
    spectrum = numpy.abs(numpy.fft.rfft(signal * numpy.hanning(len(signal))))
    return float(numpy.argmax(spectrum) * RATE / len(signal))


def checksum(header: bytes) -> int:
    total = sum(struct.unpack(f"!{len(header) // 2}H", header))
    total = (total >> 16) + (total & 0xFFFF)
    return ~(total + (total >> 16)) & 0xFFFF


def write_pcap(path: str, codec: str, payloads: list[bytes]) -> None:
    spec = CODECS[codec]
    step = spec.clock * spec.ptime_ms // 1000
    with open(path, "wb") as out:
        out.write(struct.pack("<IHHiIII", 0xA1B2C3D4, 2, 4, 0, 0, 65535, 1))
        for index, payload in enumerate(payloads):
            rtp = struct.pack("!BBHII", 0x80, spec.pt, index & 0xFFFF, index * step, 0x1234) + payload
            udp = struct.pack("!HHHH", PCAP_PORT, PCAP_PORT, 8 + len(rtp), 0) + rtp
            ip = struct.pack("!BBHHHBBH4s4s", 0x45, 0, 20 + len(udp), index & 0xFFFF, 0, 64, 17, 0,
                             bytes([10, 0, 0, 1]), bytes([10, 0, 0, 2]))
            ip = ip[:10] + struct.pack("!H", checksum(ip)) + ip[12:]
            frame = bytes(12) + b"\x08\x00" + ip + udp
            micros = index * spec.ptime_ms * 1000
            out.write(struct.pack("<IIII", micros // 1_000_000, micros % 1_000_000, len(frame), len(frame)))
            out.write(frame)


def read_rtp(path: str, port: int) -> list[tuple[int, bytes]]:
    """(payload type, payload) of RTP packets sent to a UDP port, from a tcpdump capture."""
    data = open(path, "rb").read()
    endian = "<" if data[:4] == b"\xd4\xc3\xb2\xa1" else ">"
    link = struct.unpack(endian + "I", data[20:24])[0]
    # Ethernet, Linux cooked v1, Linux cooked v2.
    offset = {1: 14, 113: 16, 276: 20}[link]
    packets = []
    position = 24
    while position + 16 <= len(data):
        length = struct.unpack(endian + "I", data[position + 8:position + 12])[0]
        frame = data[position + 16:position + 16 + length]
        position += 16 + length
        ip = frame[offset:]
        if len(ip) < 28 or ip[0] >> 4 != 4 or ip[9] != 17:
            continue
        udp = ip[(ip[0] & 0x0F) * 4:]
        if struct.unpack("!H", udp[2:4])[0] != port:
            continue
        rtp = udp[8:]
        if len(rtp) < 12 or rtp[0] >> 6 != 2:
            continue
        start = 12 + 4 * (rtp[0] & 0x0F)
        if rtp[0] & 0x10:
            start += 4 + 4 * struct.unpack("!H", rtp[start + 2:start + 4])[0]
        end = len(rtp) - (rtp[-1] if rtp[0] & 0x20 else 0)
        packets.append((rtp[1] & 0x7F, rtp[start:end]))
    return packets


def check(capture: str, port: int, codec: str, expected: float, minimum: float = 2) -> bool:
    packets = read_rtp(capture, port)
    payloads = [payload for pt, payload in packets if pt == CODECS[codec].pt]
    pcm = decode(codec, payloads) if payloads else b""
    seconds = len(pcm) / 2 / RATE
    frequency = dominant_frequency(pcm)
    types = sorted({pt for pt, _ in packets})
    print(f"{codec} on port {port}: {len(packets)} packets (types {types}), "
          f"{seconds:.1f} s decoded, {frequency:.0f} Hz (expected {expected:.0f} Hz)")
    return seconds >= minimum and abs(frequency - expected) <= 25


def check_wav(path: str, expected: float, minimum: float = 2) -> bool:
    pcm = ffmpeg(["-i", path, *pcm_output()], b"")
    seconds = len(pcm) / 2 / RATE
    frequency = dominant_frequency(pcm)
    print(f"{path}: {seconds:.1f} s, {frequency:.0f} Hz (expected {expected:.0f} Hz)")
    return seconds >= minimum and abs(frequency - expected) <= 25


def main(arguments: list[str]) -> int:
    command, *rest = arguments
    if command == "pcap":
        codec, freq, seconds, out = rest
        write_pcap(out, codec, encode(codec, tone(float(freq), float(seconds))))
        return 0
    if command == "check":
        capture, port, codec, freq, *minimum = rest
        return 0 if check(capture, int(port), codec, float(freq), *map(float, minimum)) else 1
    if command == "wav":
        path, freq = rest
        return 0 if check_wav(path, float(freq)) else 1
    if command == "selftest":
        import selftest  # noqa: F401
        return 0
    raise SystemExit(f"unknown command {command}")


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))

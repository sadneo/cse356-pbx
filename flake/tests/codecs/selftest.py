import os
import tempfile

import audio

with tempfile.TemporaryDirectory() as directory:
    for name in audio.CODECS:
        path = os.path.join(directory, f"{name}.pcap")
        audio.write_pcap(path, name, audio.encode(name, audio.tone(600, 4)))
        packets = audio.read_rtp(path, audio.PCAP_PORT)
        assert {pt for pt, _ in packets} == {audio.CODECS[name].pt}, name
        pcm = audio.decode(name, [payload for _, payload in packets])
        assert len(pcm) >= 3 * 8000 * 2, (name, len(pcm))
        frequency = audio.dominant_frequency(pcm)
        assert abs(frequency - 600) <= 25, (name, frequency)
        print(f"{name}: {len(packets)} packets, {frequency:.0f} Hz")
    payloads = audio.encode("G723", audio.tone(600, 1))
    assert {len(p) for p in payloads} == {24}, {len(p) for p in payloads}
    payloads = audio.encode("G729", audio.tone(600, 1))
    assert {len(p) for p in payloads} == {20}, {len(p) for p in payloads}
    # A silent or wrong-pitch capture must not pass.
    assert abs(audio.dominant_frequency(audio.tone(1400, 2)) - 600) > 25
    assert "a=fmtp:18 annexb=no" in audio.sdp_media("G729")
    assert audio.sdp_media("G723", "sendonly").endswith("a=ptime:30\n    a=sendonly")
    wav = os.path.join(directory, "tone.wav")
    open(wav, "wb").write(audio.ffmpeg([*audio.pcm_input(), "-f", "wav", "-"], audio.tone(600, 3)))
    assert audio.check_wav(wav, 600)
    assert not audio.check_wav(wav, 1400)

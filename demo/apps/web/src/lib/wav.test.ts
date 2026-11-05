import { describe, expect, it } from 'vitest';
import { inspectWav } from './wav';

/** Builds a minimal PCM WAV file with silent samples. */
function buildWav(options: {
  encoding?: number;
  channels?: number;
  sampleRate?: number;
  bits?: number;
  seconds?: number;
  dataSizeField?: number;
}): Uint8Array {
  const { encoding = 1, channels = 1, sampleRate = 8000, bits = 16, seconds = 1 } = options;
  const dataLength = Math.round(sampleRate * channels * (bits / 8) * seconds);
  const buffer = new Uint8Array(44 + dataLength);
  const view = new DataView(buffer.buffer);
  const write = (offset: number, text: string) =>
    [...text].forEach((char, index) => (buffer[offset + index] = char.charCodeAt(0)));

  write(0, 'RIFF');
  view.setUint32(4, 36 + dataLength, true);
  write(8, 'WAVE');
  write(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, encoding, true);
  view.setUint16(22, channels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * channels * (bits / 8), true);
  view.setUint16(32, channels * (bits / 8), true);
  view.setUint16(34, bits, true);
  write(36, 'data');
  view.setUint32(40, options.dataSizeField ?? dataLength, true);
  return buffer;
}

describe('inspectWav', () => {
  it('reads the format and duration of a PCM file', () => {
    expect(inspectWav(buildWav({ seconds: 2.5 }))).toEqual({
      ok: true,
      info: { channels: 1, sampleRate: 8000, bitsPerSample: 16, durationMs: 2500 },
    });
  });

  it('supports stereo and wide-band audio', () => {
    const result = inspectWav(buildWav({ channels: 2, sampleRate: 16000, seconds: 1 }));
    expect(result).toMatchObject({
      ok: true,
      info: { channels: 2, sampleRate: 16000, durationMs: 1000 },
    });
  });

  it('uses the real data length when a recorder left the size field empty', () => {
    const result = inspectWav(buildWav({ seconds: 1, dataSizeField: 0 }));
    expect(result).toMatchObject({ ok: true, info: { durationMs: 1000 } });
  });

  it('rejects everything that FreeSWITCH could not play natively', () => {
    expect(
      inspectWav(new TextEncoder().encode('ID3 definitely not a wav file at all')),
    ).toMatchObject({ ok: false });
    expect(inspectWav(buildWav({ encoding: 3 }))).toMatchObject({
      ok: false,
      reason: expect.stringContaining('PCM'),
    });
    expect(inspectWav(buildWav({ bits: 8 }))).toMatchObject({
      ok: false,
      reason: expect.stringContaining('16-bit'),
    });
    expect(inspectWav(buildWav({ channels: 6 }))).toMatchObject({ ok: false });
    expect(inspectWav(buildWav({ sampleRate: 4000 }))).toMatchObject({ ok: false });
    expect(inspectWav(new Uint8Array(4))).toMatchObject({ ok: false });
  });
});

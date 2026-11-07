/** What we need to know about a WAV file before FreeSWITCH plays it. */
export interface WavInfo {
  channels: number;
  sampleRate: number;
  bitsPerSample: number;
  durationMs: number;
}

export type WavResult = { ok: true; info: WavInfo } | { ok: false; reason: string };

/**
 * Reads the RIFF header of an uncompressed PCM WAV. Prompts and voicemail are always PCM, which
 * FreeSWITCH plays natively at any sample rate; other encodings would need extra modules.
 */
export function inspectWav(bytes: Uint8Array): WavResult {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const tag = (offset: number) =>
    offset + 4 <= bytes.byteLength
      ? String.fromCharCode(...bytes.subarray(offset, offset + 4))
      : "";

  if (tag(0) !== "RIFF" || tag(8) !== "WAVE") return { ok: false, reason: "not a RIFF/WAVE file" };

  let offset = 12;
  let format: Pick<WavInfo, "channels" | "sampleRate" | "bitsPerSample"> | null = null;
  let dataBytes: number | null = null;

  while (offset + 8 <= bytes.byteLength) {
    const id = tag(offset);
    const size = view.getUint32(offset + 4, true);
    const body = offset + 8;
    if (id === "fmt ") {
      if (body + 16 > bytes.byteLength) return { ok: false, reason: "truncated fmt chunk" };
      const encoding = view.getUint16(body, true);
      if (encoding !== 1) return { ok: false, reason: "only uncompressed PCM WAV is supported" };
      format = {
        channels: view.getUint16(body + 2, true),
        sampleRate: view.getUint32(body + 4, true),
        bitsPerSample: view.getUint16(body + 14, true),
      };
    } else if (id === "data") {
      // Streaming recorders may leave the size as 0 or 0xFFFFFFFF; use what is really there.
      const available = bytes.byteLength - body;
      dataBytes = size === 0 || size > available ? available : size;
      break;
    }
    offset = body + size + (size % 2);
  }

  if (!format) return { ok: false, reason: "missing fmt chunk" };
  if (dataBytes === null) return { ok: false, reason: "missing data chunk" };
  if (format.channels < 1 || format.channels > 2)
    return { ok: false, reason: "must be mono or stereo" };
  if (format.bitsPerSample !== 16) return { ok: false, reason: "must be 16-bit PCM" };
  if (format.sampleRate < 8000 || format.sampleRate > 48000) {
    return { ok: false, reason: "sample rate must be between 8000 and 48000 Hz" };
  }

  const bytesPerSecond = format.sampleRate * format.channels * (format.bitsPerSample / 8);
  return {
    ok: true,
    info: { ...format, durationMs: Math.round((dataBytes / bytesPerSecond) * 1000) },
  };
}

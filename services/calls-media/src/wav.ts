import { ORPCError } from "@orpc/server";

export function parseWav(bytes: Uint8Array): { durationMs: number } {
  const fail = (message: string): never => {
    throw new ORPCError("BAD_REQUEST", { message });
  };
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const tag = (offset: number) => String.fromCharCode(...bytes.subarray(offset, offset + 4));
  if (bytes.length < 12 || tag(0) !== "RIFF" || tag(8) !== "WAVE") fail("Use RIFF WAVE audio");
  if (view.getUint32(4, true) + 8 !== bytes.length) fail("Invalid RIFF length");
  let fmt = false,
    dataSize = 0;
  for (let offset = 12; offset < bytes.length;) {
    if (offset + 8 > bytes.length) fail("Truncated WAV chunk");
    const kind = tag(offset),
      size = view.getUint32(offset + 4, true),
      start = offset + 8;
    const end = start + size + (size % 2);
    if (end > bytes.length) fail("Truncated WAV chunk or padding");
    if (kind === "fmt ") {
      if (fmt || size < 16) fail("Invalid WAV format chunk");
      if (view.getUint16(start, true) !== 1) fail("WAV must use PCM format");
      if (view.getUint16(start + 2, true) !== 1) fail("WAV must be mono");
      if (view.getUint32(start + 4, true) !== 8000) fail("WAV must use 8000 Hz");
      if (view.getUint16(start + 14, true) !== 16) fail("WAV must use 16 bits");
      if (view.getUint16(start + 12, true) !== 2 || view.getUint32(start + 8, true) !== 16000)
        fail("Invalid WAV byte rate or block alignment");
      fmt = true;
    } else if (kind === "data") {
      if (dataSize || !size || size % 2) fail("Invalid WAV data chunk");
      dataSize = size;
    }
    offset = end;
  }
  if (!fmt || !dataSize) fail("WAV requires format and data chunks");
  return { durationMs: Math.round(dataSize / 16) };
}

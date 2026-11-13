export function wav({
  rate = 8000,
  channels = 1,
  bits = 16,
  format = 1,
  dataBytes = 16000,
  extraChunks = [] as Uint8Array[],
} = {}) {
  const extra = extraChunks.reduce(
    (size, chunk) => size + 8 + chunk.length + (chunk.length % 2),
    0,
  );
  const bytes = Buffer.alloc(44 + extra + dataBytes);
  bytes.write("RIFF", 0);
  bytes.writeUInt32LE(bytes.length - 8, 4);
  bytes.write("WAVEfmt ", 8);
  bytes.writeUInt32LE(16, 16);
  bytes.writeUInt16LE(format, 20);
  bytes.writeUInt16LE(channels, 22);
  bytes.writeUInt32LE(rate, 24);
  bytes.writeUInt32LE((rate * channels * bits) / 8, 28);
  bytes.writeUInt16LE((channels * bits) / 8, 32);
  bytes.writeUInt16LE(bits, 34);
  let offset = 36;
  for (const chunk of extraChunks) {
    bytes.write("LIST", offset);
    bytes.writeUInt32LE(chunk.length, offset + 4);
    bytes.set(chunk, offset + 8);
    offset += 8 + chunk.length + (chunk.length % 2);
  }
  bytes.write("data", offset);
  bytes.writeUInt32LE(dataBytes, offset + 4);
  return bytes;
}

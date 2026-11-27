import { ORPCError } from "@orpc/server";

const fail = (message: string): never => {
  throw new ORPCError("BAD_REQUEST", { message });
};

/**
 * Validates 8 kHz 16-bit mono PCM WAV as it streams past, buffering only chunk headers and the
 * format chunk, so recordings of any length validate in constant memory.
 */
export class WavParser {
  private held = Buffer.alloc(0);
  private need = 12;
  private skip = 0;
  private total = 0;
  private riffSize?: number;
  private inFmt = false;
  private fmt = false;
  private dataSize = 0;

  write(chunk: Uint8Array) {
    this.total += chunk.length;
    let rest = Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    while (rest.length) {
      if (this.skip) {
        const n = Math.min(this.skip, rest.length);
        this.skip -= n;
        rest = rest.subarray(n);
        continue;
      }
      const n = Math.min(this.need - this.held.length, rest.length);
      this.held = Buffer.concat([this.held, rest.subarray(0, n)]);
      rest = rest.subarray(n);
      if (this.held.length === this.need) this.step(this.held);
    }
  }

  end(): { durationMs: number; dataBytes: number } {
    if (this.riffSize === undefined) fail("Use RIFF WAVE audio");
    if (this.riffSize! + 8 !== this.total) fail("Invalid RIFF length");
    if (this.held.length || this.skip || this.inFmt) fail("Truncated WAV chunk or padding");
    if (!this.fmt || !this.dataSize) fail("WAV requires format and data chunks");
    return { durationMs: Math.round(this.dataSize / 16), dataBytes: this.dataSize };
  }

  private step(bytes: Buffer) {
    this.held = Buffer.alloc(0);
    this.need = 8;
    if (this.riffSize === undefined) {
      if (bytes.toString("latin1", 0, 4) !== "RIFF" || bytes.toString("latin1", 8, 12) !== "WAVE")
        fail("Use RIFF WAVE audio");
      this.riffSize = bytes.readUInt32LE(4);
    } else if (this.inFmt) {
      if (bytes.readUInt16LE(0) !== 1) fail("WAV must use PCM format");
      if (bytes.readUInt16LE(2) !== 1) fail("WAV must be mono");
      if (bytes.readUInt32LE(4) !== 8000) fail("WAV must use 8000 Hz");
      if (bytes.readUInt16LE(14) !== 16) fail("WAV must use 16 bits");
      if (bytes.readUInt16LE(12) !== 2 || bytes.readUInt32LE(8) !== 16000)
        fail("Invalid WAV byte rate or block alignment");
      this.inFmt = false;
      this.fmt = true;
    } else {
      const kind = bytes.toString("latin1", 0, 4),
        size = bytes.readUInt32LE(4),
        padded = size + (size % 2);
      if (kind === "fmt ") {
        // PCM format chunks are 16-18 bytes; the cap keeps a hostile size from being buffered.
        if (this.fmt || size < 16 || size > 64) fail("Invalid WAV format chunk");
        this.inFmt = true;
        this.need = padded;
      } else {
        if (kind === "data") {
          if (this.dataSize || !size || size % 2) fail("Invalid WAV data chunk");
          this.dataSize = size;
        }
        this.skip = padded;
      }
    }
  }
}

export function parseWav(bytes: Uint8Array) {
  const parser = new WavParser();
  parser.write(bytes);
  return parser.end();
}

/** The 44-byte header of an 8 kHz 16-bit mono PCM WAV holding `dataBytes` of samples. */
export function wavHeader(dataBytes: number) {
  const header = Buffer.alloc(44);
  header.write("RIFF", 0);
  header.writeUInt32LE(36 + dataBytes, 4);
  header.write("WAVEfmt ", 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(8000, 24);
  header.writeUInt32LE(16000, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36);
  header.writeUInt32LE(dataBytes, 40);
  return header;
}

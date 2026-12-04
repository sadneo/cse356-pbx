import { spawn } from "node:child_process";
import { once } from "node:events";
import { setPriority } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { wavHeader } from "./wav.ts";

/** Converts stored recordings between 8 kHz 16-bit mono PCM WAV and Ogg Opus. */
export interface AudioCodec {
  /** Encodes a validated WAV stream to Ogg Opus. */
  encode(wav: ReadableStream<Uint8Array>): ReadableStream<Uint8Array>;
  /** Decodes Ogg Opus to a WAV of exactly `dataBytes` of samples. */
  decode(ogg: ReadableStream<Uint8Array>, dataBytes: number): ReadableStream<Uint8Array>;
}

/** 24 kbit/s keeps a single tone's frequency and every sample in place at about 15% of the WAV. */
const bitrateKbps = 24;
const maxStderr = 4096;

/** Uses opusenc and opusdec from `bin` (opus-tools). */
export function opusCodec(bin: string): AudioCodec {
  return {
    // Recordings are calls; without --speech, steady tones are coded as music at about 40 kbit/s.
    // Complexity 0 takes about half the CPU of the default 10 for files about 12% larger, so a
    // busy day's recordings are re-encoded before they pile up as WAV.
    encode: (wav) =>
      run(
        join(bin, "opusenc"),
        ["--quiet", "--speech", "--comp", "0", "--bitrate", String(bitrateKbps), "-", "-"],
        wav,
      ),
    decode(ogg, dataBytes) {
      // Dither would add noise to silence; without it, silence decodes within a few steps of zero.
      const pcm = run(
        join(bin, "opusdec"),
        ["--quiet", "--rate", "8000", "--no-dither", "-", "-"],
        ogg,
      );
      return ReadableStream.from(exactly(pcm, dataBytes));
    },
  };
}

/** Prefixes the header and trims or zero-pads the decoder's output to the stored sample count. */
async function* exactly(pcm: ReadableStream<Uint8Array>, dataBytes: number) {
  yield new Uint8Array(wavHeader(dataBytes));
  let left = dataBytes;
  for await (const chunk of pcm) {
    if (chunk.length >= left) {
      yield chunk.subarray(0, left);
      left = 0;
      break;
    }
    yield chunk;
    left -= chunk.length;
  }
  if (left) yield new Uint8Array(left);
}

/** Pipes `input` through a process; its stdout errors if the input fails or the process exits non-zero. */
function run(
  file: string,
  args: string[],
  input: ReadableStream<Uint8Array>,
): ReadableStream<Uint8Array> {
  async function* output() {
    const child = spawn(file, args, { stdio: ["pipe", "pipe", "pipe"] });
    const closed = once(child, "close") as Promise<[number | null, NodeJS.Signals | null]>;
    // Encoding is batch work; API requests in the same container come first.
    if (child.pid) setPriority(child.pid, 10);
    let stderr = "";
    child.stderr.on("data", (chunk: Buffer) => {
      if (stderr.length < maxStderr) stderr += chunk.toString();
    });
    const feeding = pipeline(Readable.fromWeb(input as never), child.stdin);
    // A failed input or early process exit surfaces after stdout ends, not as an unhandled rejection.
    feeding.catch(() => child.kill());
    try {
      for await (const chunk of child.stdout) yield new Uint8Array(chunk as Buffer);
      const [[code, signal]] = await Promise.all([closed, feeding]);
      if (code !== 0)
        throw new Error(`${file} failed (${code ?? signal}): ${stderr.trim().slice(0, maxStderr)}`);
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill();
    }
  }
  return ReadableStream.from(output());
}

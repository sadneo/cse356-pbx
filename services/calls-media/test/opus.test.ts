import { execFileSync } from "node:child_process";
import { dirname } from "node:path";
import { expect, test } from "vitest";
import { opusCodec } from "../src/opus.ts";
import { parseWav } from "../src/wav.ts";
import { wav } from "./wav-fixture.ts";

const bin =
  process.env.OPUS_TOOLS_BIN ??
  dirname(execFileSync("sh", ["-c", "command -v opusenc"], { encoding: "utf8" }).trim());
const codec = opusCodec(bin);

const stream = (bytes: Uint8Array) => new Blob([bytes]).stream();
const bytes = async (body: ReadableStream<Uint8Array>) =>
  Buffer.from(await new Response(body).arrayBuffer());
const roundTrip = async (input: Buffer) =>
  bytes(codec.decode(stream(await bytes(codec.encode(stream(input)))), parseWav(input).dataBytes));

/** A WAV holding a tone of `hz`, with an odd sample count and a LIST chunk before the data. */
function tone(hz: number, samples = 80_001) {
  const file = wav({ dataBytes: samples * 2, extraChunks: [new Uint8Array(5)] });
  const data = file.length - samples * 2;
  for (let i = 0; i < samples; i++)
    file.writeInt16LE(Math.round(8000 * Math.sin((2 * Math.PI * hz * i) / 8000)), data + 2 * i);
  return file;
}
/** Energy at `hz` relative to the signal, from a Goertzel filter over the middle second. */
function share(samples: Int16Array, hz: number) {
  const part = samples.subarray(2000, 10_000);
  const k = 2 * Math.cos((2 * Math.PI * hz) / 8000);
  let s1 = 0,
    s2 = 0,
    energy = 0;
  for (const x of part) {
    [s1, s2] = [x + k * s1 - s2, s1];
    energy += x * x;
  }
  return (s1 * s1 + s2 * s2 - k * s1 * s2) / ((energy * part.length) / 2);
}

test("Opus round trips keep every sample and the tone, in a canonical WAV", async () => {
  const input = tone(466);
  const encoded = await bytes(codec.encode(stream(input)));
  expect(encoded.subarray(0, 4).toString("latin1")).toBe("OggS");
  expect(encoded.length).toBeLessThan(input.length / 4);
  const output = await roundTrip(input);
  expect(output.length).toBe(44 + 80_001 * 2);
  expect(parseWav(output)).toEqual({ durationMs: 10_000, dataBytes: 160_002 });
  const samples = new Int16Array(output.buffer, output.byteOffset + 44, 80_001);
  expect(share(samples, 466)).toBeGreaterThan(0.9);
});
test("digital silence stays within a few steps of zero", async () => {
  const output = await roundTrip(wav());
  expect(output.subarray(0, 44)).toEqual(wav().subarray(0, 44));
  const samples = new Int16Array(output.buffer, output.byteOffset + 44, 8000);
  expect(Math.max(...samples.map(Math.abs))).toBeLessThanOrEqual(4);
});
test("a failed decode errors the stream instead of serving a truncated WAV", async () => {
  await expect(bytes(codec.decode(stream(wav()), 16_000))).rejects.toThrow(/opusdec failed/);
});

import { expect, test } from "vitest";
import { parseWav, WavParser } from "../src/wav.ts";
import { wav } from "./wav-fixture.ts";

test("accepts finalized PCM and padded chunks in subarray views", () => {
  expect(parseWav(wav())).toEqual({ durationMs: 1000, dataBytes: 16000 });
  const bytes = wav({ extraChunks: [new Uint8Array(3)] });
  expect(parseWav(bytes)).toEqual({ durationMs: 1000, dataBytes: 16000 });
  expect(parseWav(Buffer.concat([Buffer.alloc(7), bytes]).subarray(7))).toEqual({
    durationMs: 1000,
    dataBytes: 16000,
  });
});
test("streamed bytes validate the same as a whole file, at any split", () => {
  const parser = new WavParser();
  for (const byte of wav({ extraChunks: [new Uint8Array(3)] }))
    parser.write(new Uint8Array([byte]));
  expect(parser.end()).toEqual({ durationMs: 1000, dataBytes: 16000 });
});
test.each([
  ["stereo", () => wav({ channels: 2 })],
  ["rate", () => wav({ rate: 44100 })],
  ["bits", () => wav({ bits: 8 })],
  ["float", () => wav({ format: 3 })],
  ["extensible", () => wav({ format: 0xfffe })],
  ["odd data", () => wav({ dataBytes: 3 })],
  ["empty data", () => wav({ dataBytes: 0 })],
  ["short header", () => Buffer.alloc(11)],
  ...(
    [
      "RIFX",
      "bad WAVE",
      "missing fmt",
      "missing data",
      "truncated data",
      "short fmt",
      "bad align",
      "bad byte rate",
      "bad RIFF length",
      "duplicate data",
      "missing pad",
    ] as const
  ).map(
    (name) =>
      [
        name,
        () => {
          const bytes = wav();
          if (name === "RIFX") bytes.write("RIFX");
          if (name === "bad WAVE") bytes.write("ABCD", 8);
          if (name === "missing fmt") bytes.write("LIST", 12);
          if (name === "missing data") bytes.write("LIST", 36);
          if (name === "truncated data") bytes.writeUInt32LE(16002, 40);
          if (name === "short fmt") bytes.writeUInt32LE(14, 16);
          if (name === "bad align") bytes.writeUInt16LE(4, 32);
          if (name === "bad byte rate") bytes.writeUInt32LE(32000, 28);
          if (name === "bad RIFF length") bytes.writeUInt32LE(bytes.length, 4);
          if (name === "duplicate data") {
            const extra = Buffer.concat([bytes, bytes.subarray(36)]);
            extra.writeUInt32LE(extra.length - 8, 4);
            return extra;
          }
          if (name === "missing pad") {
            const odd = wav({ extraChunks: [new Uint8Array(3)] });
            return odd.subarray(0, odd.length - 1);
          }
          return bytes;
        },
      ] as [string, () => Buffer],
  ),
] satisfies [string, () => Buffer][])("rejects %s", (_name, build) => {
  expect(() => parseWav(build())).toThrow(expect.objectContaining({ status: 400 }));
});

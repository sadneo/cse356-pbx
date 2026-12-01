import { fc, test } from "@fast-check/vitest";
import { expect } from "vitest";
import { parseWav, WavParser } from "../src/wav.ts";
import { wav } from "./wav-fixture.ts";

const file = fc
  .record({
    samples: fc.integer({ min: 1, max: 4_000 }),
    extraChunks: fc.array(fc.uint8Array({ maxLength: 9 }), { maxLength: 3 }),
  })
  .map(({ samples, extraChunks }) => ({
    bytes: wav({ dataBytes: 2 * samples, extraChunks }),
    samples,
  }));
const outcome = (parse: () => unknown) => {
  try {
    return parse();
  } catch (error) {
    return (error as Error).message;
  }
};

test.prop([file, fc.nat(16)])(
  "accepts PCM with padded extra chunks, in subarray views",
  ({ bytes, samples }, offset) => {
    const view = Buffer.concat([Buffer.alloc(offset), bytes]).subarray(offset);
    expect(parseWav(view)).toEqual({ durationMs: Math.round(samples / 8), dataBytes: 2 * samples });
  },
);

test.prop([file, fc.array(fc.nat(), { maxLength: 8 }), fc.option(fc.tuple(fc.nat(), fc.nat(255)))])(
  "streamed bytes validate the same as a whole file, at any split",
  ({ bytes }, splits, change) => {
    if (change) bytes[change[0] % bytes.length] = change[1];
    const parser = new WavParser();
    const cuts = [
      0,
      ...splits.map((split) => split % bytes.length).sort((a, b) => a - b),
      bytes.length,
    ];
    expect(
      outcome(() => {
        for (const [i, cut] of cuts.slice(1).entries()) parser.write(bytes.subarray(cuts[i], cut));
        return parser.end();
      }),
    ).toEqual(outcome(() => parseWav(bytes)));
  },
);

// The RIFF and WAVE tags, RIFF length, fmt tag, format fields, and data tag; the fmt and data
// sizes can change to another valid layout.
const checked = fc.oneof(fc.integer({ min: 0, max: 15 }), fc.integer({ min: 20, max: 39 }));

test.prop([checked, fc.integer({ min: 1, max: 255 })])(
  "rejects any change to a checked header byte",
  (index, delta) => {
    const bytes = wav();
    bytes[index] = (bytes[index]! + delta) % 256;
    expect(() => parseWav(bytes)).toThrow(expect.objectContaining({ status: 400 }));
  },
);

const patched = (write: (bytes: Buffer) => void) => () => {
  const bytes = wav();
  write(bytes);
  return bytes;
};

test.each([
  ["odd data", () => wav({ dataBytes: 3 })],
  ["empty data", () => wav({ dataBytes: 0 })],
  ["short header", () => Buffer.alloc(11)],
  ["truncated data", patched((bytes) => bytes.writeUInt32LE(16002, 40))],
  ["short fmt", patched((bytes) => bytes.writeUInt32LE(14, 16))],
  [
    "duplicate data",
    () => {
      const bytes = wav();
      const extra = Buffer.concat([bytes, bytes.subarray(36)]);
      extra.writeUInt32LE(extra.length - 8, 4);
      return extra;
    },
  ],
  [
    "missing pad",
    () => {
      const odd = wav({ extraChunks: [new Uint8Array(3)] });
      return odd.subarray(0, odd.length - 1);
    },
  ],
] satisfies [string, () => Buffer][])("rejects %s", (_name, build) => {
  expect(() => parseWav(build())).toThrow(expect.objectContaining({ status: 400 }));
});

// Generates a small royalty-free "music on hold" loop (soft arpeggio chimes).
//
// Output: infra/freeswitch/moh/default-moh.wav (8 kHz, mono, 16-bit PCM), which matches the
// telephony sample rate so FreeSWITCH streams it without resampling. Replace the generated file
// with licensed music for production deployments.
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const SAMPLE_RATE = 8000;
const OUT_FILE = join(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "freeswitch",
  "moh",
  "default-moh.wav",
);

// Notes in Hz: a calm C major / A minor progression played as arpeggios.
const PROGRESSION = [
  [261.63, 329.63, 392.0, 523.25], // C major
  [220.0, 261.63, 329.63, 440.0], // A minor
  [174.61, 220.0, 261.63, 349.23], // F major
  [196.0, 246.94, 293.66, 392.0], // G major
];
const NOTE_SECONDS = 0.5;
const REPEATS = 2;

/** Renders one chime: a sine with a quick attack and an exponential decay. */
function renderNote(frequency, seconds) {
  const length = Math.floor(seconds * SAMPLE_RATE);
  const samples = new Float32Array(length);
  for (let i = 0; i < length; i += 1) {
    const t = i / SAMPLE_RATE;
    const attack = Math.min(1, t / 0.01);
    const decay = Math.exp(-3.2 * t);
    const tone =
      Math.sin(2 * Math.PI * frequency * t) + 0.3 * Math.sin(4 * Math.PI * frequency * t);
    samples[i] = attack * decay * tone * 0.35;
  }
  return samples;
}

const totalNotes = PROGRESSION.length * PROGRESSION[0].length * REPEATS;
const noteLength = Math.floor(NOTE_SECONDS * SAMPLE_RATE);
const mix = new Float32Array(totalNotes * noteLength + SAMPLE_RATE);

let offset = 0;
for (let repeat = 0; repeat < REPEATS; repeat += 1) {
  for (const chord of PROGRESSION) {
    for (const frequency of chord) {
      // Notes overlap slightly so each chime rings into the next one.
      const note = renderNote(frequency, NOTE_SECONDS * 2);
      for (let i = 0; i < note.length && offset + i < mix.length; i += 1) {
        mix[offset + i] += note[i];
      }
      offset += noteLength;
    }
  }
}

const pcm = Buffer.alloc(mix.length * 2);
mix.forEach((value, index) => {
  const clamped = Math.max(-1, Math.min(1, value));
  pcm.writeInt16LE(Math.round(clamped * 32767), index * 2);
});

// Minimal RIFF/WAVE header for 16-bit mono PCM.
const header = Buffer.alloc(44);
header.write("RIFF", 0);
header.writeUInt32LE(36 + pcm.length, 4);
header.write("WAVE", 8);
header.write("fmt ", 12);
header.writeUInt32LE(16, 16);
header.writeUInt16LE(1, 20); // PCM
header.writeUInt16LE(1, 22); // mono
header.writeUInt32LE(SAMPLE_RATE, 24);
header.writeUInt32LE(SAMPLE_RATE * 2, 28);
header.writeUInt16LE(2, 32);
header.writeUInt16LE(16, 34);
header.write("data", 36);
header.writeUInt32LE(pcm.length, 40);

mkdirSync(dirname(OUT_FILE), { recursive: true });
writeFileSync(OUT_FILE, Buffer.concat([header, pcm]));
console.log(`Wrote ${OUT_FILE} (${(mix.length / SAMPLE_RATE).toFixed(1)} seconds)`);

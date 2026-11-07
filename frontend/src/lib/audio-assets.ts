import { randomUUID } from "node:crypto";
import { type AudioAsset, audioAssets, getDatabase } from "@pbx/db";
import { deleteObject, getObjectBytes, headObjectSize, putObject } from "./storage";
import { inspectWav } from "./wav";

/** About ten minutes of 8 kHz mono audio; prompts are short, this only stops abuse. */
export const MAX_AUDIO_BYTES = 10 * 1024 * 1024;

export function audioObjectKey(tenantId: string, assetId: string): string {
  return `tenants/${tenantId}/audio/${assetId}.wav`;
}

export function newAssetId(): string {
  return randomUUID();
}

export type StoreAudioResult =
  | { ok: true; asset: AudioAsset }
  | { ok: false; status: number; error: string };

async function insertAsset(input: {
  tenantId: string;
  assetId: string;
  name: string;
  sizeBytes: number;
  durationMs: number;
}): Promise<AudioAsset> {
  const [asset] = await getDatabase()
    .insert(audioAssets)
    .values({
      id: input.assetId,
      tenantId: input.tenantId,
      name: input.name,
      objectKey: audioObjectKey(input.tenantId, input.assetId),
      contentType: "audio/wav",
      sizeBytes: input.sizeBytes,
      durationMs: input.durationMs,
    })
    .returning();
  if (!asset) throw new Error("Audio insert returned no row");
  return asset;
}

/** Fallback path: the file came through this server, so validate it and store it. */
export async function storeUploadedAudio(input: {
  tenantId: string;
  name: string;
  bytes: Uint8Array;
}): Promise<StoreAudioResult> {
  if (input.bytes.byteLength === 0 || input.bytes.byteLength > MAX_AUDIO_BYTES) {
    return { ok: false, status: 413, error: "The file is empty or larger than 10 MB." };
  }
  const wav = inspectWav(input.bytes);
  if (!wav.ok) return { ok: false, status: 400, error: `Not a usable WAV file: ${wav.reason}.` };

  const assetId = newAssetId();
  await putObject(audioObjectKey(input.tenantId, assetId), input.bytes, "audio/wav");
  const asset = await insertAsset({
    tenantId: input.tenantId,
    assetId,
    name: input.name,
    sizeBytes: input.bytes.byteLength,
    durationMs: wav.info.durationMs,
  });
  return { ok: true, asset };
}

/**
 * Direct-upload path: the browser already PUT the file to the presigned URL. The upload is only
 * accepted after the stored bytes pass the same checks; otherwise the object is deleted again.
 */
export async function finalizeDirectUpload(input: {
  tenantId: string;
  assetId: string;
  name: string;
}): Promise<StoreAudioResult> {
  const key = audioObjectKey(input.tenantId, input.assetId);
  const size = await headObjectSize(key);
  if (size === null) return { ok: false, status: 400, error: "The upload did not arrive." };
  if (size === 0 || size > MAX_AUDIO_BYTES) {
    await deleteObject(key);
    return { ok: false, status: 413, error: "The file is empty or larger than 10 MB." };
  }

  const bytes = await getObjectBytes(key);
  const wav = bytes ? inspectWav(bytes) : null;
  if (!bytes || !wav?.ok) {
    await deleteObject(key);
    const reason = wav && !wav.ok ? wav.reason : "unreadable";
    return { ok: false, status: 400, error: `Not a usable WAV file: ${reason}.` };
  }

  const asset = await insertAsset({
    tenantId: input.tenantId,
    assetId: input.assetId,
    name: input.name,
    sizeBytes: bytes.byteLength,
    durationMs: wav.info.durationMs,
  });
  return { ok: true, asset };
}

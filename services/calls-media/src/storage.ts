import {
  DeleteObjectCommand,
  GetObjectCommand,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import { ORPCError } from "@orpc/server";

export interface ObjectStore {
  put(key: string, bytes: Uint8Array): Promise<void>;
  get(
    key: string,
    signal?: AbortSignal,
  ): Promise<{ body: ReadableStream<Uint8Array>; byteSize: number } | null>;
  remove(key: string): Promise<void>;
}

export function objectStore(): ObjectStore {
  let client: S3Client | undefined;
  let bucket: string;
  function configured() {
    if (client) return client;
    const values = [
      "S3_ENDPOINT",
      "S3_REGION",
      "S3_BUCKET",
      "S3_ACCESS_KEY_ID",
      "S3_SECRET_ACCESS_KEY",
    ].map((key) => process.env[key]);
    if (values.some((value) => !value)) throw unavailable();
    const [endpoint, region, name, accessKeyId, secretAccessKey] = values as [
      string,
      string,
      string,
      string,
      string,
    ];
    try {
      const url = new URL(endpoint);
      if (!["http:", "https:"].includes(url.protocol)) throw new Error();
    } catch (error) {
      throw unavailable(error);
    }
    bucket = name;
    client = new S3Client({
      endpoint,
      region,
      credentials: { accessKeyId, secretAccessKey },
      forcePathStyle: true,
      maxAttempts: 2,
      requestChecksumCalculation: "WHEN_REQUIRED",
      requestHandler: {
        connectionTimeout: 5000,
        requestTimeout: 30000,
        throwOnRequestTimeout: true,
      },
    });
    return client;
  }
  function unavailable(cause?: unknown) {
    return new ORPCError("SERVICE_UNAVAILABLE", { message: "Audio storage unavailable", cause });
  }
  return {
    async put(key, bytes) {
      try {
        await configured().send(
          new PutObjectCommand({ Bucket: bucket, Key: key, Body: bytes, ContentType: "audio/wav" }),
          { abortSignal: AbortSignal.timeout(30000) },
        );
      } catch (error) {
        throw unavailable(error);
      }
    },
    async get(key, signal) {
      try {
        const abortSignal = AbortSignal.any([
          AbortSignal.timeout(30000),
          ...(signal ? [signal] : []),
        ]);
        const result = await configured().send(new GetObjectCommand({ Bucket: bucket, Key: key }), {
          abortSignal,
        });
        if (!result.Body || result.ContentLength === undefined) throw unavailable();
        return { body: result.Body.transformToWebStream(), byteSize: result.ContentLength };
      } catch (error) {
        if (signal?.aborted) throw error;
        if ((error as { name?: string }).name === "NoSuchKey") return null;
        throw unavailable(error);
      }
    },
    async remove(key) {
      try {
        await configured().send(new DeleteObjectCommand({ Bucket: bucket, Key: key }), {
          abortSignal: AbortSignal.timeout(30000),
        });
      } catch (error) {
        throw unavailable(error);
      }
    },
  };
}

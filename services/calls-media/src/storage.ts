import { DeleteObjectCommand, GetObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { Upload } from "@aws-sdk/lib-storage";
import { ORPCError } from "@orpc/server";

export interface ObjectStore {
  /** Streams the body to storage; errors the body raises (validation, size) pass through. */
  put(key: string, body: ReadableStream<Uint8Array>, contentType?: string): Promise<void>;
  get(
    key: string,
    signal?: AbortSignal,
  ): Promise<{ body: ReadableStream<Uint8Array>; byteSize: number } | null>;
  remove(key: string): Promise<void>;
}

/** Six-hour recordings are ~350 MB; this matches Node's default 5-minute request timeout. */
const putTimeoutMs = 5 * 60_000;

export function objectStore({ responseTimeoutMs = 30_000 } = {}): ObjectStore {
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
    async put(key, body, contentType = "audio/wav") {
      // Multipart upload holds a few 5 MB parts in memory instead of the whole object.
      const upload = new Upload({
        client: configured(),
        params: { Bucket: bucket, Key: key, Body: body, ContentType: contentType },
      });
      const timer = setTimeout(() => void upload.abort(), putTimeoutMs);
      try {
        await upload.done();
      } catch (error) {
        if (error instanceof ORPCError) throw error;
        throw unavailable(error);
      } finally {
        clearTimeout(timer);
      }
    },
    async get(key, signal) {
      // The SDK keeps the abort signal attached until the body is read, so the timeout must stop
      // once the response starts: a long recording takes minutes to reach a slow client.
      const response = new AbortController();
      const timer = setTimeout(() => response.abort(), responseTimeoutMs);
      try {
        const result = await configured().send(new GetObjectCommand({ Bucket: bucket, Key: key }), {
          abortSignal: signal ? AbortSignal.any([response.signal, signal]) : response.signal,
        });
        if (!result.Body || result.ContentLength === undefined) throw unavailable();
        return { body: result.Body.transformToWebStream(), byteSize: result.ContentLength };
      } catch (error) {
        if (signal?.aborted) throw error;
        if ((error as { name?: string }).name === "NoSuchKey") return null;
        throw unavailable(error);
      } finally {
        clearTimeout(timer);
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

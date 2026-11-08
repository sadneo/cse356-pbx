import {
  CreateBucketCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  HeadBucketCommand,
  HeadObjectCommand,
  PutBucketCorsCommand,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { getServerEnv } from "./env";

const globalForStorage = globalThis as unknown as {
  __pbxS3?: S3Client;
  __pbxBucketReady?: Promise<void>;
};

/** S3 client for AWS S3 or any compatible service (RustFS in development). */
export function getS3Client(): S3Client {
  if (!globalForStorage.__pbxS3) {
    const env = getServerEnv();
    globalForStorage.__pbxS3 = new S3Client({
      region: env.S3_REGION,
      endpoint: env.S3_ENDPOINT,
      forcePathStyle: env.S3_FORCE_PATH_STYLE,
      // The SDK default signs a CRC32 of the empty body into presigned PUTs; strict servers
      // (Garage, AWS) then reject the real upload with InvalidDigest.
      requestChecksumCalculation: "WHEN_REQUIRED",
      credentials: { accessKeyId: env.S3_ACCESS_KEY_ID, secretAccessKey: env.S3_SECRET_ACCESS_KEY },
    });
  }
  return globalForStorage.__pbxS3;
}

/**
 * Creates the bucket on first use. Development storage starts empty, and creating it here avoids a
 * manual setup step. CORS is configured best-effort so browsers can upload prompts directly with a
 * presigned URL; the server-side upload route is the fallback when a backend ignores it.
 */
export function ensureBucket(): Promise<void> {
  globalForStorage.__pbxBucketReady ??= (async () => {
    const env = getServerEnv();
    const client = getS3Client();
    try {
      await client.send(new HeadBucketCommand({ Bucket: env.S3_BUCKET }));
    } catch {
      await client.send(new CreateBucketCommand({ Bucket: env.S3_BUCKET }));
    }
    try {
      await client.send(
        new PutBucketCorsCommand({
          Bucket: env.S3_BUCKET,
          CORSConfiguration: {
            CORSRules: [
              {
                AllowedMethods: ["PUT", "GET", "HEAD"],
                AllowedOrigins: ["http://localhost:3000", "http://127.0.0.1:3000"],
                AllowedHeaders: ["*"],
                ExposeHeaders: ["ETag"],
                MaxAgeSeconds: 3000,
              },
            ],
          },
        }),
      );
    } catch {
      // Not every S3-compatible server implements bucket CORS; uploads then go through the app.
    }
  })().catch((error: unknown) => {
    // Allow a retry on the next request instead of caching a failure forever.
    globalForStorage.__pbxBucketReady = undefined;
    throw error;
  });
  return globalForStorage.__pbxBucketReady;
}

export async function putObject(key: string, body: Uint8Array, contentType: string): Promise<void> {
  await ensureBucket();
  await getS3Client().send(
    new PutObjectCommand({
      Bucket: getServerEnv().S3_BUCKET,
      Key: key,
      Body: body,
      ContentType: contentType,
    }),
  );
}

export interface StoredObject {
  body: ReadableStream<Uint8Array>;
  contentType: string;
  contentLength: number | undefined;
}

/** Streams an object. Returns null when the key does not exist. */
export async function getObject(key: string): Promise<StoredObject | null> {
  await ensureBucket();
  try {
    const result = await getS3Client().send(
      new GetObjectCommand({ Bucket: getServerEnv().S3_BUCKET, Key: key }),
    );
    if (!result.Body) return null;
    return {
      body: result.Body.transformToWebStream() as ReadableStream<Uint8Array>,
      contentType: result.ContentType ?? "application/octet-stream",
      contentLength: result.ContentLength,
    };
  } catch (error) {
    if ((error as { name?: string }).name === "NoSuchKey") return null;
    throw error;
  }
}

/** Short-lived URL that lets a browser upload one object straight to storage. */
export async function presignUpload(
  key: string,
  contentType: string,
  expiresInSec = 300,
): Promise<string> {
  await ensureBucket();
  return getSignedUrl(
    getS3Client(),
    new PutObjectCommand({ Bucket: getServerEnv().S3_BUCKET, Key: key, ContentType: contentType }),
    { expiresIn: expiresInSec },
  );
}

/** Size of a stored object in bytes, or null when it does not exist. */
export async function headObjectSize(key: string): Promise<number | null> {
  await ensureBucket();
  try {
    const result = await getS3Client().send(
      new HeadObjectCommand({ Bucket: getServerEnv().S3_BUCKET, Key: key }),
    );
    return result.ContentLength ?? 0;
  } catch (error) {
    const name = (error as { name?: string }).name;
    if (name === "NotFound" || name === "NoSuchKey") return null;
    throw error;
  }
}

/** Reads a whole object into memory. Callers check the size first (see `headObjectSize`). */
export async function getObjectBytes(key: string): Promise<Uint8Array | null> {
  await ensureBucket();
  try {
    const result = await getS3Client().send(
      new GetObjectCommand({ Bucket: getServerEnv().S3_BUCKET, Key: key }),
    );
    return result.Body ? await result.Body.transformToByteArray() : null;
  } catch (error) {
    if ((error as { name?: string }).name === "NoSuchKey") return null;
    throw error;
  }
}

/** Deletes an object; a missing key is not an error. */
export async function deleteObject(key: string): Promise<void> {
  await ensureBucket();
  await getS3Client().send(new DeleteObjectCommand({ Bucket: getServerEnv().S3_BUCKET, Key: key }));
}

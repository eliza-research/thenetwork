import { DeleteObjectCommand, GetObjectCommand, ListObjectsV2Command, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { Upload } from "@aws-sdk/lib-storage";
import { nodeReadable } from "./streams.ts";

type Settings = { endpoint: string; bucket: string; accessKeyId: string; secretAccessKey: string; region: string };

const CONTROL_CHARS = /[\u0000-\u001f\u007f]/u;

function assertNonEmptyToken(value: unknown, name: string): string {
  if (typeof value !== "string" || value.trim().length === 0 || CONTROL_CHARS.test(value)) {
    throw new RangeError(`invalid ObjectStore ${name}`);
  }
  return value;
}

function assertEndpoint(value: unknown): string {
  const endpoint = assertNonEmptyToken(value, "endpoint");
  let parsed: URL;
  try {
    parsed = new URL(endpoint);
  } catch {
    throw new RangeError(`invalid ObjectStore endpoint URL: ${endpoint}`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new RangeError(`ObjectStore endpoint must use http or https: ${parsed.protocol}`);
  }
  return endpoint;
}

function assertBucket(value: unknown): string {
  const bucket = assertNonEmptyToken(value, "bucket");
  if (bucket.trim() !== bucket || bucket.includes("/") || bucket.includes("\\")) {
    throw new RangeError(`invalid ObjectStore bucket: ${bucket}`);
  }
  return bucket;
}

function assertKey(value: unknown): string {
  if (typeof value !== "string" || value.trim().length === 0 || CONTROL_CHARS.test(value)) {
    throw new RangeError("invalid ObjectStore key");
  }
  if (value.startsWith("/") || value.startsWith("\\") || value.includes("\\")) {
    throw new RangeError(`ObjectStore key must be a relative slash-separated path: ${value}`);
  }
  const segments = value.split("/");
  if (segments.some(seg => seg === ".." || seg === ".")) {
    throw new RangeError(`ObjectStore key must not contain dot segments: ${value}`);
  }
  return value;
}

function assertOptionalHeader(value: unknown, name: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value.trim().length === 0 || CONTROL_CHARS.test(value)) {
    throw new RangeError(`invalid ObjectStore ${name}`);
  }
  return value;
}

function assertPrefixOrCursor(value: unknown, name: string): string {
  if (typeof value !== "string" || CONTROL_CHARS.test(value)) {
    throw new RangeError(`invalid ObjectStore ${name}`);
  }
  return value;
}

export class ObjectStore {
  private readonly client: S3Client;
  private readonly bucket: string;

  constructor({ endpoint, bucket, accessKeyId, secretAccessKey, region }: Settings) {
    const validEndpoint = assertEndpoint(endpoint);
    this.bucket = assertBucket(bucket);
    const validRegion = assertNonEmptyToken(region, "region");
    const validAccessKeyId = assertNonEmptyToken(accessKeyId, "accessKeyId");
    const validSecretAccessKey = assertNonEmptyToken(secretAccessKey, "secretAccessKey");
    this.client = new S3Client({
      endpoint: validEndpoint, region: validRegion, forcePathStyle: true,
      credentials: { accessKeyId: validAccessKeyId, secretAccessKey: validSecretAccessKey },
      requestChecksumCalculation: "WHEN_REQUIRED", responseChecksumValidation: "WHEN_REQUIRED",
    });
  }

  async write(key: string, value: string | Uint8Array | Blob, options?: { type?: string }) {
    const validKey = assertKey(key);
    const contentType = assertOptionalHeader(options?.type, "content type");
    const content = value instanceof Blob ? nodeReadable(value.stream()) : value;
    const length = value instanceof Blob ? value.size : typeof value === "string" ? Buffer.byteLength(value) : value.byteLength;
    const params = { Bucket: this.bucket, Key: validKey, Body: content, ContentType: contentType, ContentLength: length };
    if (value instanceof Blob && value.size > 8 * 1024 * 1024) {
      await new Upload({ client: this.client, params, partSize: 8 * 1024 * 1024 }).done();
    } else await this.client.send(new PutObjectCommand(params));
  }

  async delete(key: string) {
    const validKey = assertKey(key);
    await this.client.send(new DeleteObjectCommand({ Bucket: this.bucket, Key: validKey }));
  }

  private async body(key: string) {
    const validKey = assertKey(key);
    const { Body } = await this.client.send(new GetObjectCommand({ Bucket: this.bucket, Key: validKey }));
    if (!Body) throw new Error("Object store returned an empty response");
    return Body;
  }

  async stream(key: string) { return (await this.body(key)).transformToWebStream(); }

  file(key: string) {
    const validKey = assertKey(key);
    return {
      text: async () => (await this.body(validKey)).transformToString(),
      arrayBuffer: async () => Uint8Array.from(await (await this.body(validKey)).transformToByteArray()).buffer,
    };
  }

  async list({ prefix, startAfter }: { prefix: string; startAfter?: string }) {
    const validPrefix = assertPrefixOrCursor(prefix, "prefix");
    const validStartAfter = startAfter === undefined ? undefined : assertPrefixOrCursor(startAfter, "startAfter");
    const result = await this.client.send(new ListObjectsV2Command({
      Bucket: this.bucket, Prefix: validPrefix, StartAfter: validStartAfter,
    }));
    return {
      contents: result.Contents?.flatMap(object => object.Key === undefined ? [] : [{ key: object.Key }]) ?? [],
      isTruncated: result.IsTruncated ?? false,
    };
  }
}

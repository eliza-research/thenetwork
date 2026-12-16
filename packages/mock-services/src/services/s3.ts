import { createHash } from "node:crypto";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { escapeXml, md5Hex, sha256Hex, type ServiceContext, type ServiceResult } from "../http-helpers.ts";
import type { MockSessionState, S3StoredObject } from "../state.ts";
import { decodeAwsChunkedIfNeeded, verifySigV4, type SigV4Credentials } from "./sigv4.ts";

const privateBucketsByState = new WeakMap<MockSessionState, Set<string>>();

function privateBucketsOf(state: MockSessionState): Set<string> {
  let set = privateBucketsByState.get(state);
  if (!set) {
    set = new Set();
    privateBucketsByState.set(state, set);
  }
  return set;
}

export function setS3BucketPrivate(state: MockSessionState, bucket: string, isPrivate: boolean): void {
  const set = privateBucketsOf(state);
  if (isPrivate) set.add(bucket);
  else set.delete(bucket);
}

function isBucketPrivate(state: MockSessionState, bucket: string): boolean {
  if (privateBucketsOf(state).has(bucket)) return true;
  return /^(?:ntwrk-(?:photos|backups|trajectories)|r2-|photos$|backups$|trajectories$)/i.test(bucket);
}

function hasS3Auth(req: Request, url: URL): boolean {
  return (
    req.headers.has("authorization") ||
    url.searchParams.has("X-Amz-Algorithm") ||
    url.searchParams.has("X-Amz-Signature")
  );
}

export interface S3BucketAuthConfig {
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
  publicLeak?: boolean;
}

const bucketAuthConfigs = new WeakMap<MockSessionState, Map<string, S3BucketAuthConfig>>();

function getBucketAuthMap(state: MockSessionState): Map<string, S3BucketAuthConfig> {
  let map = bucketAuthConfigs.get(state);
  if (!map) {
    map = new Map();
    bucketAuthConfigs.set(state, map);
  }
  return map;
}

export function registerS3Bucket(state: MockSessionState, config: S3BucketAuthConfig): void {
  getBucketAuthMap(state).set(config.bucket, { ...config });
}

export function setS3BucketPublicLeak(state: MockSessionState, bucket: string, publicLeak: boolean): void {
  const cfg = getBucketAuthMap(state).get(bucket);
  if (cfg) cfg.publicLeak = publicLeak;
}

function r2UnauthenticatedXml(): Response {
  return new Response(
    `<?xml version="1.0" encoding="UTF-8"?><Error><Code>InvalidArgument</Code><Message>Authorization</Message></Error>`,
    { status: 400, headers: { "content-type": "application/xml; charset=utf-8" } },
  );
}

function s3XmlError(code: string, message: string, resource: string, status: number): Response {
  const xml = `<?xml version="1.0" encoding="UTF-8"?>\n<Error><Code>${escapeXml(code)}</Code><Message>${escapeXml(message)}</Message><Resource>${escapeXml(resource)}</Resource></Error>`;
  return new Response(xml, {
    status,
    headers: { "content-type": "application/xml; charset=utf-8" },
  });
}

function getBucket(ctx: ServiceContext, bucket: string): Map<string, S3StoredObject> {
  let map = ctx.state.s3Buckets.get(bucket);
  if (!map) {
    map = new Map();
    ctx.state.s3Buckets.set(bucket, map);
  }
  return map;
}

function safeDirSegment(raw: string): string | null {
  if (!raw || raw.includes("\0") || raw.includes("/") || raw.includes("\\")) return null;
  const cleaned = raw.replace(/[^a-zA-Z0-9._-]/g, "_");
  if (!cleaned || cleaned === "." || cleaned === ".." || cleaned.includes("..")) return null;
  return cleaned;
}

function mirrorToDisk(ctx: ServiceContext, bucket: string, key: string, body: Uint8Array | null): void {
  if (!ctx.registry.s3Dir) return;
  const safeSession = safeDirSegment(ctx.state.sessionId);
  const safeBucket = safeDirSegment(bucket);
  if (!safeSession || !safeBucket) return;
  if (!key || key.includes("\0") || key.startsWith("/") || key.includes("\\")) return;
  const keySegments = key.split("/");
  if (keySegments.some((seg) => seg === "" || seg === "." || seg === "..")) return;

  const baseDir = resolve(ctx.registry.s3Dir);
  const root = resolve(baseDir, safeSession, safeBucket);
  if (!root.startsWith(`${baseDir}${sep}`)) return;
  const full = resolve(root, key);
  if (!full.startsWith(`${root}${sep}`)) return;

  if (body === null) {
    try {
      rmSync(full, { force: true });
    } catch {
    }
    return;
  }
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, body);
}

function decodeKeyPath(raw: string): string {
  return raw
    .split("/")
    .map((seg) => decodeURIComponent(seg))
    .join("/");
}

export async function handleS3Request(
  ctx: ServiceContext,
  req: Request,
  url: URL,
  opts: { rootMounted?: boolean } = {},
): Promise<ServiceResult | null> {
  let rest: string;
  if (url.pathname.startsWith("/s3/")) {
    rest = url.pathname.slice("/s3/".length);
  } else if (opts.rootMounted && url.pathname.startsWith("/") && url.pathname.length > 1) {
    rest = url.pathname.slice(1);
  } else {
    return null;
  }
  const slashIdx = rest.indexOf("/");
  const bucket = decodeURIComponent(slashIdx < 0 ? rest : rest.slice(0, slashIdx));
  const rawKey = slashIdx < 0 ? "" : rest.slice(slashIdx + 1);
  const key = rawKey ? decodeKeyPath(rawKey) : "";

  if (!bucket) {
    return {
      service: "s3",
      response: s3XmlError("InvalidBucketName", "Bucket name is required", url.pathname, 400),
    };
  }

  const nowMs = ctx.registry.clock.now();
  const nowIso = ctx.registry.clock.iso();
  const bucketAuth = getBucketAuthMap(ctx.state).get(bucket);
  const needsBody = req.method === "PUT" || req.method === "POST";
  const rawBodyBytes = needsBody ? new Uint8Array(await req.arrayBuffer()) : new Uint8Array(0);
  const decodedBodyBytes = needsBody ? decodeAwsChunkedIfNeeded(req, rawBodyBytes) : rawBodyBytes;

  if (bucketAuth) {
    const hasAuth = req.headers.has("authorization") || url.searchParams.has("X-Amz-Signature");
    if (!hasAuth) {
      if (!(bucketAuth.publicLeak && (req.method === "GET" || req.method === "HEAD") && key)) {
        return {
          service: "s3",
          response: r2UnauthenticatedXml(),
          requestSummary: { bucket, key, auth: "missing" },
          responseSummary: { status: 400, code: "InvalidArgument" },
        };
      }
    } else {
      const creds: SigV4Credentials = {
        accessKeyId: bucketAuth.accessKeyId,
        secretAccessKey: bucketAuth.secretAccessKey,
      };
      const verified = verifySigV4(req, rawBodyBytes, creds, { service: "s3", nowMs });
      if (!verified.ok) {
        const expired = verified.reason === "expired_presign";
        const status = expired || verified.reason === "unknown_access_key" || verified.reason === "signature_mismatch" ? 403 : 400;
        const message = expired ? "Request has expired" : `SigV4 verification failed: ${verified.reason}`;
        const code =
          verified.reason === "signature_mismatch"
            ? "SignatureDoesNotMatch"
            : verified.reason === "unknown_access_key"
              ? "InvalidAccessKeyId"
              : verified.reason === "payload_hash_mismatch"
                ? "XAmzContentSHA256Mismatch"
                : "AccessDenied";
        return {
          service: "s3",
          response: s3XmlError(code, message, url.pathname, status),
          requestSummary: { bucket, key, authFailed: verified.reason },
          responseSummary: { status, code },
        };
      }
    }
  } else {
    const authed = hasS3Auth(req, url);
    if (authed) {
      const payloadSha = req.headers.get("x-amz-content-sha256")?.trim() ?? "";
      if (/^[0-9a-f]{64}$/i.test(payloadSha)) {
        const actualSha = sha256Hex(rawBodyBytes);
        if (payloadSha.toLowerCase() !== actualSha) {
          return {
            service: "s3",
            response: s3XmlError(
              "XAmzContentSHA256Mismatch",
              "The provided 'x-amz-content-sha256' header does not match what was computed.",
              url.pathname,
              400,
            ),
            requestSummary: { bucket, key, authFailed: "payload_hash_mismatch" },
            responseSummary: { status: 400, code: "XAmzContentSHA256Mismatch" },
          };
        }
      }
    }
    if (authed && (req.method === "PUT" || req.method === "POST")) {
      privateBucketsOf(ctx.state).add(bucket);
    }
    if ((req.method === "GET" || req.method === "HEAD") && isBucketPrivate(ctx.state, bucket) && !authed) {
      return {
        service: "s3",
        response: r2UnauthenticatedXml(),
        requestSummary: { bucket, key, unauthenticated: true },
      };
    }
  }

  if (req.method === "HEAD" && !key) {
    getBucket(ctx, bucket);
    return {
      service: "s3",
      response: new Response(null, { status: 200 }),
      requestSummary: { bucket, action: "head_bucket" },
    };
  }

  if (req.method === "GET" && (!key || url.searchParams.get("list-type") === "2")) {
    const store = getBucket(ctx, bucket);
    const prefix = url.searchParams.get("prefix") ?? "";
    const delimiter = url.searchParams.get("delimiter") ?? "";
    const continuationToken = url.searchParams.get("continuation-token") ?? "";
    const startAfterParam = url.searchParams.get("start-after") ?? "";
    const cursor = continuationToken || startAfterParam;
    const maxKeys = Math.max(1, Math.min(1000, Number(url.searchParams.get("max-keys") ?? 1000) || 1000));

    const matchedKeys = [...store.keys()]
      .filter((k) => k.startsWith(prefix) && (!cursor || k > cursor))
      .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

    type ListEntry = { kind: "object"; key: string } | { kind: "prefix"; prefix: string; lastKey: string };
    const entries: ListEntry[] = [];
    const prefixEntries = new Map<string, Extract<ListEntry, { kind: "prefix" }>>();
    for (const k of matchedKeys) {
      if (delimiter) {
        const afterPrefix = k.slice(prefix.length);
        const delimIdx = afterPrefix.indexOf(delimiter);
        if (delimIdx >= 0) {
          const commonPrefix = prefix + afterPrefix.slice(0, delimIdx + delimiter.length);
          const seen = prefixEntries.get(commonPrefix);
          if (seen) {
            seen.lastKey = k;
          } else {
            const entry: Extract<ListEntry, { kind: "prefix" }> = { kind: "prefix", prefix: commonPrefix, lastKey: k };
            prefixEntries.set(commonPrefix, entry);
            entries.push(entry);
          }
          continue;
        }
      }
      entries.push({ kind: "object", key: k });
    }

    const isTruncated = entries.length > maxKeys;
    const pageEntries = entries.slice(0, maxKeys);
    const pageKeys = pageEntries
      .filter((e): e is { kind: "object"; key: string } => e.kind === "object")
      .map((e) => e.key);
    const pageCommonPrefixes = pageEntries
      .filter((e): e is Extract<ListEntry, { kind: "prefix" }> => e.kind === "prefix")
      .map((e) => e.prefix);
    const lastEntry = pageEntries[pageEntries.length - 1];
    const nextToken = isTruncated && lastEntry
      ? (lastEntry.kind === "object" ? lastEntry.key : lastEntry.lastKey)
      : "";

    const contentsXml = pageKeys
      .map((k) => {
        const obj = store.get(k)!;
        return `<Contents><Key>${escapeXml(obj.key)}</Key><LastModified>${escapeXml(obj.lastModifiedIso)}</LastModified><ETag>${escapeXml(obj.etag)}</ETag><Size>${obj.body.byteLength}</Size><StorageClass>STANDARD</StorageClass></Contents>`;
      })
      .join("");
    const commonPrefixesXml = pageCommonPrefixes
      .map((cp) => `<CommonPrefixes><Prefix>${escapeXml(cp)}</Prefix></CommonPrefixes>`)
      .join("");

    const xml =
      `<?xml version="1.0" encoding="UTF-8"?>\n<ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">` +
      `<Name>${escapeXml(bucket)}</Name>` +
      `<Prefix>${escapeXml(prefix)}</Prefix>` +
      `${delimiter ? `<Delimiter>${escapeXml(delimiter)}</Delimiter>` : ""}` +
      `${startAfterParam ? `<StartAfter>${escapeXml(startAfterParam)}</StartAfter>` : ""}` +
      `${continuationToken ? `<ContinuationToken>${escapeXml(continuationToken)}</ContinuationToken>` : ""}` +
      `<KeyCount>${pageEntries.length}</KeyCount>` +
      `<MaxKeys>${maxKeys}</MaxKeys>` +
      `<IsTruncated>${isTruncated ? "true" : "false"}</IsTruncated>` +
      `${nextToken ? `<NextContinuationToken>${escapeXml(nextToken)}</NextContinuationToken>` : ""}` +
      `${contentsXml}${commonPrefixesXml}</ListBucketResult>`;
    return {
      service: "s3",
      response: new Response(xml, {
        status: 200,
        headers: { "content-type": "application/xml; charset=utf-8" },
      }),
      requestSummary: { bucket, prefix, delimiter, startAfter: startAfterParam, maxKeys },
      responseSummary: { keyCount: pageEntries.length, commonPrefixCount: pageCommonPrefixes.length, isTruncated },
    };
  }

  if (req.method === "POST" && url.searchParams.has("uploads") && key) {
    const uploadId = ctx.registry.nextId(ctx.state, "mpu");
    ctx.state.s3Multiparts.set(uploadId, {
      uploadId,
      bucket,
      key,
      contentType: req.headers.get("content-type") ?? "application/octet-stream",
      parts: new Map(),
      initiatedAtMs: ctx.registry.clock.now(),
    });
    const xml = `<?xml version="1.0" encoding="UTF-8"?>\n<InitiateMultipartUploadResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Bucket>${escapeXml(bucket)}</Bucket><Key>${escapeXml(key)}</Key><UploadId>${escapeXml(uploadId)}</UploadId></InitiateMultipartUploadResult>`;
    return {
      service: "s3",
      response: new Response(xml, { status: 200, headers: { "content-type": "application/xml; charset=utf-8" } }),
      requestSummary: { bucket, key, action: "initiate_multipart" },
      responseSummary: { uploadId },
    };
  }

  const uploadId = url.searchParams.get("uploadId");
  const partNumberRaw = url.searchParams.get("partNumber");

  if (req.method === "PUT" && uploadId && partNumberRaw && key) {
    const mpu = ctx.state.s3Multiparts.get(uploadId);
    if (!mpu || mpu.bucket !== bucket || mpu.key !== key) {
      return { service: "s3", response: s3XmlError("NoSuchUpload", "The specified upload does not exist.", url.pathname, 404) };
    }
    const partNumber = Number.parseInt(partNumberRaw, 10);
    const bytes = decodedBodyBytes;
    const etag = `"${md5Hex(bytes)}"`;
    mpu.parts.set(partNumber, { etag, body: bytes });
    return {
      service: "s3",
      response: new Response(null, { status: 200, headers: { etag } }),
      requestSummary: { bucket, key, uploadId, partNumber, bytes: bytes.byteLength },
      responseSummary: { etag },
    };
  }

  if (req.method === "POST" && uploadId && key) {
    const mpu = ctx.state.s3Multiparts.get(uploadId);
    if (!mpu || mpu.bucket !== bucket || mpu.key !== key) {
      return { service: "s3", response: s3XmlError("NoSuchUpload", "The specified upload does not exist.", url.pathname, 404) };
    }
    const xmlBody = new TextDecoder().decode(decodedBodyBytes);
    const requestedPartMatches = [...xmlBody.matchAll(/<PartNumber>\s*(\d+)\s*<\/PartNumber>/g)];
    let orderedParts: Array<[number, { etag: string; body: Uint8Array }]>;
    if (requestedPartMatches.length > 0) {
      orderedParts = [];
      for (const m of requestedPartMatches) {
        const partNum = Number.parseInt(m[1]!, 10);
        const found = mpu.parts.get(partNum);
        if (!found) {
          return {
            service: "s3",
            response: s3XmlError("InvalidPart", `Part ${partNum} not found in multipart upload.`, url.pathname, 400),
          };
        }
        orderedParts.push([partNum, found]);
      }
    } else {
      orderedParts = [...mpu.parts.entries()].sort((a, b) => a[0] - b[0]);
    }
    const totalLen = orderedParts.reduce((acc, [, part]) => acc + part.body.byteLength, 0);
    const merged = new Uint8Array(totalLen);
    const rawPartMd5Digests: Buffer[] = [];
    let offset = 0;
    for (const [, part] of orderedParts) {
      merged.set(part.body, offset);
      offset += part.body.byteLength;
      rawPartMd5Digests.push(createHash("md5").update(part.body).digest());
    }
    const multipartMd5 = createHash("md5").update(Buffer.concat(rawPartMd5Digests)).digest("hex");
    const etag = `"${multipartMd5}-${orderedParts.length}"`;
    const stored: S3StoredObject = {
      key,
      body: merged,
      etag,
      contentType: mpu.contentType,
      lastModifiedIso: nowIso,
    };
    getBucket(ctx, bucket).set(key, stored);
    ctx.state.s3Multiparts.delete(uploadId);
    mirrorToDisk(ctx, bucket, key, merged);

    const location = `${ctx.baseUrl}/s3/${encodeURIComponent(bucket)}/${key}`;
    const xml = `<?xml version="1.0" encoding="UTF-8"?>\n<CompleteMultipartUploadResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Location>${escapeXml(location)}</Location><Bucket>${escapeXml(bucket)}</Bucket><Key>${escapeXml(key)}</Key><ETag>${escapeXml(etag)}</ETag></CompleteMultipartUploadResult>`;
    return {
      service: "s3",
      response: new Response(xml, { status: 200, headers: { "content-type": "application/xml; charset=utf-8", etag } }),
      requestSummary: { bucket, key, uploadId, parts: orderedParts.length },
      responseSummary: { bytes: merged.byteLength, etag },
    };
  }

  if (req.method === "DELETE" && uploadId && key) {
    ctx.state.s3Multiparts.delete(uploadId);
    return { service: "s3", response: new Response(null, { status: 204 }), requestSummary: { bucket, key, uploadId, action: "abort_multipart" } };
  }

  if (req.method === "PUT" && key && req.headers.has("x-amz-copy-source")) {
    const copySource = (req.headers.get("x-amz-copy-source") ?? "").trim().replace(/^\//, "");
    const copySlash = copySource.indexOf("/");
    const sourceBucketRaw = copySlash < 0 ? copySource : copySource.slice(0, copySlash);
    const sourceKeyRaw = copySlash < 0 ? "" : copySource.slice(copySlash + 1).split("?")[0] ?? "";
    let sourceBucket = "";
    let sourceKey = "";
    try {
      sourceBucket = decodeURIComponent(sourceBucketRaw);
      sourceKey = decodeKeyPath(sourceKeyRaw);
    } catch {
      return {
        service: "s3",
        response: s3XmlError("InvalidArgument", "The x-amz-copy-source header is not a valid bucket/key path.", url.pathname, 400),
        requestSummary: { bucket, key, action: "copy_object" },
      };
    }
    if (!sourceBucket || !sourceKey) {
      return {
        service: "s3",
        response: s3XmlError("InvalidArgument", "The x-amz-copy-source header must name a source bucket and key.", url.pathname, 400),
        requestSummary: { bucket, key, action: "copy_object" },
      };
    }
    if (isBucketPrivate(ctx.state, sourceBucket) && !hasS3Auth(req, url)) {
      return {
        service: "s3",
        response: r2UnauthenticatedXml(),
        requestSummary: { bucket, key, sourceBucket, sourceKey, unauthenticated: true },
      };
    }
    const sourceStore = ctx.state.s3Buckets.get(sourceBucket);
    if (!sourceStore) {
      return {
        service: "s3",
        response: s3XmlError("NoSuchBucket", "The specified bucket does not exist.", sourceBucket, 404),
        requestSummary: { bucket, key, sourceBucket, sourceKey, action: "copy_object" },
      };
    }
    const source = sourceStore.get(sourceKey);
    if (!source) {
      return {
        service: "s3",
        response: s3XmlError("NoSuchKey", "The specified key does not exist.", join(sourceBucket, sourceKey), 404),
        requestSummary: { bucket, key, sourceBucket, sourceKey, action: "copy_object" },
      };
    }
    const metadataDirective = (req.headers.get("x-amz-metadata-directive") ?? "COPY").toUpperCase();
    if (sourceBucket === bucket && sourceKey === key && metadataDirective !== "REPLACE") {
      return {
        service: "s3",
        response: s3XmlError(
          "InvalidRequest",
          "This copy request is illegal because it is trying to copy an object to itself without changing the object's metadata, storage class, website redirect location or encryption attributes.",
          url.pathname,
          400,
        ),
        requestSummary: { bucket, key, sourceBucket, sourceKey, action: "copy_object" },
      };
    }
    const stored: S3StoredObject = {
      key,
      body: new Uint8Array(source.body),
      etag: source.etag,
      contentType:
        metadataDirective === "REPLACE" && req.headers.get("content-type")
          ? req.headers.get("content-type")!
          : source.contentType,
      lastModifiedIso: nowIso,
    };
    getBucket(ctx, bucket).set(key, stored);
    mirrorToDisk(ctx, bucket, key, stored.body);
    const xml =
      `<?xml version="1.0" encoding="UTF-8"?>\n<CopyObjectResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">` +
      `<LastModified>${escapeXml(nowIso)}</LastModified><ETag>${escapeXml(stored.etag)}</ETag></CopyObjectResult>`;
    return {
      service: "s3",
      response: new Response(xml, {
        status: 200,
        headers: { "content-type": "application/xml; charset=utf-8", etag: stored.etag },
      }),
      requestSummary: { bucket, key, sourceBucket, sourceKey, action: "copy_object" },
      responseSummary: { bytes: stored.body.byteLength, etag: stored.etag },
    };
  }

  if (req.method === "PUT" && key) {
    const bytes = decodedBodyBytes;
    const etag = `"${md5Hex(bytes)}"`;
    const contentType = req.headers.get("content-type") ?? "application/octet-stream";
    const stored: S3StoredObject = {
      key,
      body: bytes,
      etag,
      contentType,
      lastModifiedIso: nowIso,
    };
    getBucket(ctx, bucket).set(key, stored);
    mirrorToDisk(ctx, bucket, key, bytes);
    return {
      service: "s3",
      response: new Response(null, { status: 200, headers: { etag } }),
      requestSummary: { bucket, key, bytes: bytes.byteLength, contentType },
      responseSummary: { etag },
    };
  }

  if ((req.method === "GET" || req.method === "HEAD") && key) {
    const obj = getBucket(ctx, bucket).get(key);
    if (!obj) {
      return {
        service: "s3",
        response:
          req.method === "HEAD"
            ? new Response(null, { status: 404 })
            : s3XmlError("NoSuchKey", "The specified key does not exist.", join(bucket, key), 404),
        requestSummary: { bucket, key },
        responseSummary: { found: false },
      };
    }
    const headers: Record<string, string> = {
      "content-type": obj.contentType,
      "content-length": String(obj.body.byteLength),
      etag: obj.etag,
      "last-modified": new Date(obj.lastModifiedIso).toUTCString(),
    };
    const bodyCopy = req.method === "HEAD" ? null : new Uint8Array(obj.body);
    return {
      service: "s3",
      response: new Response(bodyCopy, { status: 200, headers }),
      requestSummary: { bucket, key },
      responseSummary: { bytes: obj.body.byteLength, etag: obj.etag },
    };
  }

  if (req.method === "DELETE" && key) {
    const existed = getBucket(ctx, bucket).delete(key);
    mirrorToDisk(ctx, bucket, key, null);
    return {
      service: "s3",
      response: new Response(null, { status: 204 }),
      requestSummary: { bucket, key },
      responseSummary: { deleted: existed },
    };
  }

  return {
    service: "s3",
    response: s3XmlError("MethodNotAllowed", `Unsupported S3 method ${req.method}`, url.pathname, 405),
  };
}

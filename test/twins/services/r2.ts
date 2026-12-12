import { createHash, randomUUID } from "node:crypto";
import { SimClock, type Clock } from "../../../packages/core/src/clock.ts";
import {
  createTwinServer,
  NamespaceStore,
  type FaultRule,
  type TrafficRecorder,
  type TwinServer,
} from "../runtime.ts";
import { verifySigV4, type SigV4Credentials } from "../sigv4.ts";

export interface R2BucketConfig {
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
  /** When true, unauthenticated GET returns 200 (simulates an accidental public bucket leak). */
  publicLeak?: boolean;
}

export interface R2StoredObject {
  key: string;
  body: Uint8Array;
  contentType: string;
  etag: string;
  lastModifiedMs: number;
}

export interface R2TwinOptions {
  buckets?: R2BucketConfig[];
  region?: string;
  clock?: Clock;
  traffic?: TrafficRecorder;
}

export interface R2Twin {
  readonly server: TwinServer;
  readonly endpoint: string;
  readonly photosBucket: R2BucketConfig;
  readonly backupsBucket: R2BucketConfig;
  readonly trajectoriesBucket: R2BucketConfig;
  fault(rule: FaultRule): void;
  clearFaults(): void;
  /** Register an additional isolated bucket with its own SigV4 credentials. */
  addBucket(config: R2BucketConfig): void;
  /** Toggle public-leak mode for a bucket (used to test assertBucketPrivate failure detection). */
  setPublicLeak(bucket: string, leak: boolean): void;
  /** Inspect objects stored inside a bucket. */
  objects(bucket: string): ReadonlyMap<string, R2StoredObject>;
  reset(): void;
  stop(): Promise<void>;
}

const xmlEscape = (s: string): string =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&apos;");

const md5Etag = (bytes: Uint8Array): string => `"${createHash("md5").update(bytes).digest("hex")}"`;

function xmlResponse(xml: string, status = 200, headers?: Record<string, string>): Response {
  return new Response(xml, {
    status,
    headers: { "content-type": "application/xml; charset=utf-8", ...headers },
  });
}

/** Exact Cloudflare R2 unauthenticated GET response expected by deploy/backup/lib.ts `isR2UnauthenticatedS3Error`. */
function r2UnauthenticatedXml(): Response {
  return xmlResponse(
    `<?xml version="1.0" encoding="UTF-8"?><Error><Code>InvalidArgument</Code><Message>Authorization</Message></Error>`,
    400,
  );
}

function s3ErrorXml(code: string, message: string, status: number): Response {
  return xmlResponse(
    `<?xml version="1.0" encoding="UTF-8"?><Error><Code>${xmlEscape(code)}</Code><Message>${xmlEscape(message)}</Message></Error>`,
    status,
  );
}

/**
 * Decode AWS chunked payload framing (`STREAMING-AWS4-HMAC-SHA256-PAYLOAD` or
 * `STREAMING-UNSIGNED-PAYLOAD-TRAILER`) if the SDK used chunked transfer.
 */
function decodeAwsChunkedIfNeeded(req: Request, raw: Uint8Array): Uint8Array {
  const sha = req.headers.get("x-amz-content-sha256") ?? "";
  if (!sha.startsWith("STREAMING-") || !req.headers.has("x-amz-decoded-content-length")) {
    return raw;
  }
  const out: Uint8Array[] = [];
  let offset = 0;
  while (offset < raw.byteLength) {
    let crlf = -1;
    for (let i = offset; i < raw.byteLength - 1; i++) {
      if (raw[i] === 0x0d && raw[i + 1] === 0x0a) {
        crlf = i;
        break;
      }
    }
    if (crlf < 0) return raw;
    const headerLine = new TextDecoder().decode(raw.subarray(offset, crlf));
    const sizeHex = headerLine.split(";")[0]?.trim() ?? "";
    const chunkLen = Number.parseInt(sizeHex, 16);
    if (!Number.isFinite(chunkLen) || chunkLen < 0) return raw;
    offset = crlf + 2;
    if (chunkLen === 0) break;
    out.push(raw.subarray(offset, offset + chunkLen));
    offset += chunkLen + 2; // skip trailing \r\n
  }
  const total = out.reduce((n, b) => n + b.byteLength, 0);
  const merged = new Uint8Array(total);
  let pos = 0;
  for (const part of out) {
    merged.set(part, pos);
    pos += part.byteLength;
  }
  return merged;
}

interface MultipartUploadState {
  uploadId: string;
  bucket: string;
  key: string;
  contentType: string;
  parts: Map<number, { body: Uint8Array; etag: string }>;
}

export async function createR2Twin(opts: R2TwinOptions = {}): Promise<R2Twin> {
  const clock = opts.clock ?? new SimClock();
  const region = opts.region ?? "auto";

  const photosBucket: R2BucketConfig = {
    bucket: "ntwrk-photos-twin",
    accessKeyId: "AKIA_TWIN_PHOTOS_01",
    secretAccessKey: "twin-r2-photos-secret-access-key-01",
  };
  const backupsBucket: R2BucketConfig = {
    bucket: "ntwrk-backups-twin",
    accessKeyId: "AKIA_TWIN_BACKUPS_01",
    secretAccessKey: "twin-r2-backups-secret-access-key-01",
  };
  const trajectoriesBucket: R2BucketConfig = {
    bucket: "ntwrk-trajectories-twin",
    accessKeyId: "AKIA_TWIN_TRAJ_01",
    secretAccessKey: "twin-r2-trajectories-secret-access-key-01",
  };

  const initialBuckets = opts.buckets ?? [photosBucket, backupsBucket, trajectoriesBucket];

  interface R2State {
    bucketConfigs: Map<string, R2BucketConfig>;
    objects: Map<string, Map<string, R2StoredObject>>;
    uploads: Map<string, MultipartUploadState>;
  }

  const makeState = (): R2State => {
    const bucketConfigs = new Map<string, R2BucketConfig>();
    const objects = new Map<string, Map<string, R2StoredObject>>();
    for (const cfg of initialBuckets) {
      bucketConfigs.set(cfg.bucket, { ...cfg });
      objects.set(cfg.bucket, new Map());
    }
    return {
      bucketConfigs,
      objects,
      uploads: new Map(),
    };
  };

  const nsStore = new NamespaceStore<R2State>(makeState);

  let server!: TwinServer;
  server = await createTwinServer({
    service: "r2",
    clock,
    traffic: opts.traffic,
    onReset: (ns) => nsStore.reset(ns),
    listNamespaces: () => nsStore.namespaces(),
    getState: (ns) => {
      const st = nsStore.get(ns);
      const buckets: Record<string, string[]> = {};
      for (const [name, objs] of st.objects.entries()) {
        buckets[name] = [...objs.keys()].sort();
      }
      return {
        service: "r2",
        namespace: ns ?? "default",
        recordedRequests: server.records().length,
        armedFaults: server.faults.list().length,
        buckets,
        activeUploads: st.uploads.size,
      };
    },
    handler: async ({ req, url, bodyBytes, bodyText, namespace }) => {
      const st = nsStore.get(namespace);
      const trimmed = url.pathname.replace(/^\/+/, "");
      const slashIdx = trimmed.indexOf("/");
      const bucketName = decodeURIComponent(slashIdx === -1 ? trimmed : trimmed.slice(0, slashIdx));
      const rawKey = slashIdx === -1 ? "" : trimmed.slice(slashIdx + 1);
      const key = rawKey ? rawKey.split("/").map((s) => decodeURIComponent(s)).join("/") : "";

      if (!bucketName) {
        return s3ErrorXml("InvalidBucketName", "Bucket name is required", 400);
      }

      const bucketCfg = st.bucketConfigs.get(bucketName);
      if (!bucketCfg) {
        return s3ErrorXml("NoSuchBucket", `The specified bucket does not exist: ${bucketName}`, 404);
      }

      const hasAuth =
        req.headers.has("authorization") ||
        url.searchParams.has("X-Amz-Algorithm") ||
        url.searchParams.has("X-Amz-Signature");

      if (!hasAuth) {
        if ((req.method === "GET" || req.method === "HEAD") && bucketCfg.publicLeak && key) {
          const obj = st.objects.get(bucketName)?.get(key);
          if (!obj) return s3ErrorXml("NoSuchKey", "The specified key does not exist.", 404);
          return new Response(req.method === "HEAD" ? null : new Uint8Array(obj.body), {
            status: 200,
            headers: {
              "content-type": obj.contentType,
              "content-length": String(obj.body.byteLength),
              etag: obj.etag,
              "last-modified": new Date(obj.lastModifiedMs).toUTCString(),
            },
          });
        }
        return r2UnauthenticatedXml();
      }

      const bucketCred: SigV4Credentials = {
        accessKeyId: bucketCfg.accessKeyId,
        secretAccessKey: bucketCfg.secretAccessKey,
      };
      const acceptedRegions = region === "auto" ? (["auto", "us-east-1", ""] as const) : region;
      const verified = verifySigV4(req, bodyBytes, bucketCred, {
        region: acceptedRegions,
        service: "s3",
        nowMs: clock.now(),
      });
      if (!verified.ok) {
        if (verified.reason === "expired_presign") {
          return s3ErrorXml("AccessDenied", "Request has expired", 403);
        }
        if (verified.reason === "payload_hash_mismatch") {
          return s3ErrorXml("XAmzContentSHA256Mismatch", `SigV4 verification failed: ${verified.reason}`, 400);
        }
        const code =
          verified.reason === "unknown_access_key"
            ? "InvalidAccessKeyId"
            : "SignatureDoesNotMatch";
        return s3ErrorXml(code, `SigV4 verification failed: ${verified.reason}`, 403);
      }

      const bucketObjects = st.objects.get(bucketName)!;

      if (req.method === "GET" && !key && url.searchParams.get("list-type") === "2") {
        const prefix = url.searchParams.get("prefix") ?? "";
        const delimiter = url.searchParams.get("delimiter") ?? "";
        const startAfterParam = url.searchParams.get("start-after") ?? "";
        const continuationTokenParam = url.searchParams.get("continuation-token") ?? "";
        const cursor = continuationTokenParam || startAfterParam;
        const maxKeysRaw = Number(url.searchParams.get("max-keys") ?? "1000");
        const maxKeys = Number.isFinite(maxKeysRaw) && maxKeysRaw > 0 ? Math.min(1000, Math.floor(maxKeysRaw)) : 1000;

        const matching = [...bucketObjects.values()]
          .filter((o) => o.key.startsWith(prefix) && (!cursor || o.key > cursor))
          .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));

        type ListEntry =
          | { kind: "object"; sortKey: string; obj: R2StoredObject }
          | { kind: "prefix"; sortKey: string; prefix: string; lastKey: string };

        const entries: ListEntry[] = [];
        const prefixEntries = new Map<string, Extract<ListEntry, { kind: "prefix" }>>();
        for (const obj of matching) {
          if (delimiter) {
            const rest = obj.key.slice(prefix.length);
            const delimIdx = rest.indexOf(delimiter);
            if (delimIdx >= 0) {
              const cp = prefix + rest.slice(0, delimIdx + delimiter.length);
              const seen = prefixEntries.get(cp);
              if (seen) {
                seen.lastKey = obj.key;
              } else {
                const entry: Extract<ListEntry, { kind: "prefix" }> = { kind: "prefix", sortKey: cp, prefix: cp, lastKey: obj.key };
                prefixEntries.set(cp, entry);
                entries.push(entry);
              }
              continue;
            }
          }
          entries.push({ kind: "object", sortKey: obj.key, obj });
        }
        entries.sort((a, b) => (a.sortKey < b.sortKey ? -1 : a.sortKey > b.sortKey ? 1 : 0));

        const isTruncated = entries.length > maxKeys;
        const pageEntries = isTruncated ? entries.slice(0, maxKeys) : entries;
        const page = pageEntries.filter((e): e is Extract<ListEntry, { kind: "object" }> => e.kind === "object").map((e) => e.obj);
        const commonPrefixes = pageEntries.filter((e): e is Extract<ListEntry, { kind: "prefix" }> => e.kind === "prefix").map((e) => e.prefix);
        const lastEntry = pageEntries[pageEntries.length - 1]!;
        const nextToken = isTruncated ? (lastEntry.kind === "object" ? lastEntry.sortKey : lastEntry.lastKey) : undefined;

        const contentsXml = page
          .map(
            (o) =>
              `<Contents><Key>${xmlEscape(o.key)}</Key><LastModified>${new Date(o.lastModifiedMs).toISOString()}</LastModified><ETag>${xmlEscape(o.etag)}</ETag><Size>${o.body.byteLength}</Size><StorageClass>STANDARD</StorageClass></Contents>`,
          )
          .join("");
        const commonPrefixesXml = commonPrefixes
          .map((cp) => `<CommonPrefixes><Prefix>${xmlEscape(cp)}</Prefix></CommonPrefixes>`)
          .join("");

        return xmlResponse(
          `<?xml version="1.0" encoding="UTF-8"?>` +
            `<ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">` +
            `<Name>${xmlEscape(bucketName)}</Name>` +
            `<Prefix>${xmlEscape(prefix)}</Prefix>` +
            (delimiter ? `<Delimiter>${xmlEscape(delimiter)}</Delimiter>` : "") +
            `<KeyCount>${page.length + commonPrefixes.length}</KeyCount>` +
            `<MaxKeys>${maxKeys}</MaxKeys>` +
            `<IsTruncated>${isTruncated ? "true" : "false"}</IsTruncated>` +
            (continuationTokenParam ? `<ContinuationToken>${xmlEscape(continuationTokenParam)}</ContinuationToken>` : "") +
            (startAfterParam ? `<StartAfter>${xmlEscape(startAfterParam)}</StartAfter>` : "") +
            (nextToken ? `<NextContinuationToken>${xmlEscape(nextToken)}</NextContinuationToken>` : "") +
            contentsXml +
            commonPrefixesXml +
            `</ListBucketResult>`,
          200,
        );
      }

      if (!key) {
        if (req.method === "HEAD") return new Response(null, { status: 200 });
        return s3ErrorXml("InvalidRequest", "Object key is required", 400);
      }

      if (req.method === "POST" && url.searchParams.has("uploads")) {
        const uploadId = `up_${randomUUID().replace(/-/g, "")}`;
        st.uploads.set(uploadId, {
          uploadId,
          bucket: bucketName,
          key,
          contentType: req.headers.get("content-type") ?? "application/octet-stream",
          parts: new Map(),
        });
        return xmlResponse(
          `<?xml version="1.0" encoding="UTF-8"?>` +
            `<InitiateMultipartUploadResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">` +
            `<Bucket>${xmlEscape(bucketName)}</Bucket>` +
            `<Key>${xmlEscape(key)}</Key>` +
            `<UploadId>${xmlEscape(uploadId)}</UploadId>` +
            `</InitiateMultipartUploadResult>`,
          200,
        );
      }

      const uploadId = url.searchParams.get("uploadId");
      if (req.method === "PUT" && uploadId) {
        const partNumber = Number(url.searchParams.get("partNumber"));
        const state = st.uploads.get(uploadId);
        if (!state || state.bucket !== bucketName || state.key !== key) {
          return s3ErrorXml("NoSuchUpload", "The specified multipart upload does not exist.", 404);
        }
        if (!Number.isInteger(partNumber) || partNumber < 1) {
          return s3ErrorXml("InvalidArgument", "Invalid partNumber", 400);
        }
        const decoded = decodeAwsChunkedIfNeeded(req, bodyBytes);
        const etag = md5Etag(decoded);
        state.parts.set(partNumber, { body: new Uint8Array(decoded), etag });
        return new Response(null, { status: 200, headers: { etag } });
      }

      if (req.method === "POST" && uploadId) {
        const state = st.uploads.get(uploadId);
        if (!state || state.bucket !== bucketName || state.key !== key) {
          return s3ErrorXml("NoSuchUpload", "The specified multipart upload does not exist.", 404);
        }
        const partMatches = [...bodyText.matchAll(/<PartNumber>(\d+)<\/PartNumber>/g)].map((m) => Number(m[1]));
        const orderedNumbers =
          partMatches.length > 0 ? partMatches : [...state.parts.keys()].sort((a, b) => a - b);

        const chunks: Uint8Array[] = [];
        const partMd5Bytes: Buffer[] = [];
        let total = 0;
        for (const num of orderedNumbers) {
          const part = state.parts.get(num);
          if (!part) return s3ErrorXml("InvalidPart", `Missing part ${num}`, 400);
          chunks.push(part.body);
          partMd5Bytes.push(createHash("md5").update(part.body).digest());
          total += part.body.byteLength;
        }
        const combined = new Uint8Array(total);
        let offset = 0;
        for (const chunk of chunks) {
          combined.set(chunk, offset);
          offset += chunk.byteLength;
        }
        const etag = `"${createHash("md5").update(Buffer.concat(partMd5Bytes)).digest("hex")}-${orderedNumbers.length}"`;
        bucketObjects.set(key, {
          key,
          body: combined,
          contentType: state.contentType,
          etag,
          lastModifiedMs: clock.now(),
        });
        st.uploads.delete(uploadId);
        return xmlResponse(
          `<?xml version="1.0" encoding="UTF-8"?>` +
            `<CompleteMultipartUploadResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">` +
            `<Location>${xmlEscape(`${url.origin}/${bucketName}/${key}`)}</Location>` +
            `<Bucket>${xmlEscape(bucketName)}</Bucket>` +
            `<Key>${xmlEscape(key)}</Key>` +
            `<ETag>${xmlEscape(etag)}</ETag>` +
            `</CompleteMultipartUploadResult>`,
          200,
        );
      }

      if (req.method === "DELETE" && uploadId) {
        st.uploads.delete(uploadId);
        return new Response(null, { status: 204 });
      }

      if (req.method === "PUT") {
        const decoded = decodeAwsChunkedIfNeeded(req, bodyBytes);
        const contentType = req.headers.get("content-type") ?? "application/octet-stream";
        const etag = md5Etag(decoded);
        bucketObjects.set(key, {
          key,
          body: new Uint8Array(decoded),
          contentType,
          etag,
          lastModifiedMs: clock.now(),
        });
        return new Response(null, { status: 200, headers: { etag } });
      }

      if (req.method === "GET" || req.method === "HEAD") {
        const obj = bucketObjects.get(key);
        if (!obj) {
          return req.method === "HEAD"
            ? new Response(null, { status: 404 })
            : s3ErrorXml("NoSuchKey", "The specified key does not exist.", 404);
        }
        return new Response(req.method === "HEAD" ? null : new Uint8Array(obj.body), {
          status: 200,
          headers: {
            "content-type": obj.contentType,
            "content-length": String(obj.body.byteLength),
            etag: obj.etag,
            "last-modified": new Date(obj.lastModifiedMs).toUTCString(),
          },
        });
      }

      if (req.method === "DELETE") {
        bucketObjects.delete(key);
        return new Response(null, { status: 204 });
      }

      return s3ErrorXml("MethodNotAllowed", `Unsupported method ${req.method}`, 405);
    },
  });

  return {
    server,
    endpoint: server.origin,
    photosBucket,
    backupsBucket,
    trajectoriesBucket,
    fault: (rule) => server.fault(rule),
    clearFaults: () => server.clearFaults(),
    addBucket(config) {
      const st = nsStore.defaultState;
      st.bucketConfigs.set(config.bucket, { ...config });
      if (!st.objects.has(config.bucket)) st.objects.set(config.bucket, new Map());
    },
    setPublicLeak(bucket, leak) {
      const cfg = nsStore.defaultState.bucketConfigs.get(bucket);
      if (!cfg) throw new Error(`Unknown R2 bucket: ${bucket}`);
      cfg.publicLeak = leak;
    },
    objects(bucket) {
      return new Map(nsStore.defaultState.objects.get(bucket) ?? []);
    },
    reset() {
      server.clearFaults();
      server.clearTraffic();
      nsStore.reset();
    },
    stop: () => server.stop(),
  };
}

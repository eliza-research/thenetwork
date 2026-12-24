import { setTimeout as waitForMs } from "node:timers/promises";
import { fileAt } from "@thenetwork/core/runtime/files";
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { chmod, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { ObjectStore } from "@thenetwork/core/runtime/object-store";
import type { SQL } from "@thenetwork/core/runtime/postgres";
import { ratingMaxBytes, ratingMaxPhotos, uploadMaxBytes, uploadMaxPerPerson, photoSlotsFull, photoSubjectAllowed } from "@thenetwork/core/rules/photoPolicy";
import {
  canCheckReturnedScore, canCheckWrittenScore, canRecordScoreRemoval, canRecordScoreWrite, canReceiveScore, canSupplyPhotos,
  initial as ratingInitial, ratingPhotoSelectionCurrent, step as stepRating,
} from "@thenetwork/core/rules/photoRating";
import {
  canCheckSlots, canCleanImage, canFinishRerate, canRecordRatingClear, canRecordRemovedBytes, canRecordRemovedRow,
  canRecordUploadBytes, canRecordUploadDiscard, canRecordUploadRow, canReserveRow, canScreenFile,
  initial as photoChangeInitial, photoChangeStaleMs, photoHoldAllowed, ratingHoldAllowed, type PhotoChange, step as stepPhotoChange, unfinishedPhotoDue,
} from "@thenetwork/core/rules/photoRetention";
import { domainAllowsPhotos } from "@thenetwork/core/rules/memberDomains";
import { cloudflareAiToken } from "../../core/src/llm.ts";
import { canBeMatched } from "../../core/src/policy.ts";
import { effectiveAgeAt } from "./age.ts";
import { ageFloorColumns, ageStandingOf, PgPeopleStore } from "./pg-store.ts";
import { isLoveDomain, type AppId } from "./apps.ts";
import { readCapped, readCappedText } from "@thenetwork/core/body";
import type { MembershipState, PeopleStore } from "./store.ts";
import {
  DEFAULT_CLEF_WEIGHTS, isOpaquePhotoId, makeClefRaterFromEnv, validateClefWeights,
  type AppearanceRater, type AppearanceScore, type ClefRaterOptions, type ClefWeights, type PhotoReadinessDiagnostic, type RatingSubject,
} from "@thenetwork/engine/photos";

type RaterStatus = "on" | "on_placeholder" | "off_env" | "refused_weights";

export async function photoRaterFromEnv(
  env: Record<string, string | undefined>,
  o: { fetch?: ClefRaterOptions["fetch"]; sleep?: (ms: number) => Promise<void>; log?: (s: string) => void; readFile?: (path: string) => Promise<string> } = {},
): Promise<{ rater?: AppearanceRater; status: RaterStatus; weights?: string; detail?: string }> {
  if (!cloudflareAiToken(env) || !env.CLOUDFLARE_ACCOUNT_ID?.trim()) return { status: "off_env", detail: "CLOUDFLARE_AI_TOKEN and CLOUDFLARE_ACCOUNT_ID are required" };
  let w: ClefWeights = DEFAULT_CLEF_WEIGHTS;
  if (env.CLEF_WEIGHTS_PATH) {
    try {
      const raw = JSON.parse(await (o.readFile ?? (p => fileAt(p).text()))(env.CLEF_WEIGHTS_PATH)) as ClefWeights & { provenance?: unknown };
      if (typeof raw.version !== "string" || !raw.version.trim()) return { status: "refused_weights", detail: "the weights file has no version" };
      const prov = raw.provenance as { fitter?: unknown; fittedAt?: unknown } | undefined;
      if (raw.placeholder !== false || !prov || typeof prov !== "object" || typeof prov.fitter !== "string" || typeof prov.fittedAt !== "string")
        return { status: "refused_weights", detail: `weights ${raw.version} carry no provenance (fitter, fittedAt) or are a placeholder` };
      w = validateClefWeights(raw);
    } catch (e) { return { status: "refused_weights", detail: (e as Error).message }; }
  }
  const rater = withRetry(makeClefRaterFromEnv(env, { weights: w, ...(o.fetch ? { fetch: o.fetch } : {}) }), { attempts: 3, ...(o.sleep ? { sleep: o.sleep } : {}), ...(o.log ? { log: o.log } : {}) });
  return env.CLEF_WEIGHTS_PATH
    ? { rater, status: "on", weights: w.version }
    : { rater, status: "on_placeholder", weights: w.version, detail: "placeholder Clef weights (no CLEF_WEIGHTS_PATH): they ship until fitted weights pass the P2 decision rule" };
}

export type PhotoType = "image/jpeg" | "image/png" | "image/webp";
export const PHOTO_TYPES: readonly PhotoType[] = ["image/jpeg", "image/png", "image/webp"];
export const PHOTO_APPS: readonly AppId[] = ["love"];
export const PHOTO_MAX_BYTES = uploadMaxBytes;
export const PHOTO_MAX_PER_PERSON = uploadMaxPerPerson;
export const PHOTO_VIEW_TTL_MS = 5 * 60_000;
/** A reserved or hidden photo row older than this is from an upload or a delete that did not finish (a crash): the sweep ends it. */
export const PHOTO_PENDING_MS = photoChangeStaleMs;
export const PHOTO_CONSENT = {
  version: "2026-11-23",
  text: "I agree that slop.date may store these photos privately. The matchmaker may use them, privately, to learn who I might like and who might like me. No other member sees them unless I ask the agent to send one to a match, and no score from them is ever shown to anyone. A person on the safety team looks at a photo after a report, and at a photo that I send to a match when the automatic check does not clear it. Photos are for adults (18+) only. I can delete them and their rating by texting DELETE PHOTOS, except after a ban, when the safety team keeps them.",
} as const;

export function newPhotoBatchId(): string { return randomBytes(16).toString("hex"); }
const PHOTO_LABEL = /^[a-z0-9]+([ -][a-z0-9]+){0,2}$/;
const PHOTO_LABEL_MAX = 24;

export function newPhotoId(): string {
  for (;;) {
    const id = `ph_${randomBytes(12).toString("hex")}`;
    if (isOpaquePhotoId(id)) return id;
  }
}

export interface PhotoRow {
  id: string; personId: string; app: AppId; storageKey: string; contentType: PhotoType; bytes: number; sha256: string;
  consentVersion: string; createdAt: number; label: string | null; batchId: string | null;
}
export type PhotoLabelResult = "ok" | "taken" | "not_found";
export type PhotoRater = AppearanceRater;
export const RATER_MAX_PHOTOS = ratingMaxPhotos;
export const RATER_MAX_BYTES = ratingMaxBytes;

export function retryable(e: unknown): boolean {
  const status = (e as { status?: unknown })?.status;
  if (typeof status === "number") return status === 408 || status === 429 || status >= 500;
  return e instanceof TypeError || (e instanceof Error && (e.name === "TimeoutError" || e.name === "AbortError"));
}

export interface RetryOptions { attempts?: number; baseMs?: number; sleep?: (ms: number) => Promise<void>; log?: (s: string) => void }
const retried = new WeakMap<AppearanceRater, { inner: AppearanceRater; options: RetryOptions }>();
export const retryParts = (r: AppearanceRater) => retried.get(r);

export function withRetry(r: AppearanceRater, o: RetryOptions = {}): AppearanceRater {
  const attempts = o.attempts === undefined ? 3 : Number.isFinite(o.attempts) ? Math.max(1, Math.floor(o.attempts)) : 1;
  const base = o.baseMs !== undefined && Number.isFinite(o.baseMs) ? Math.max(0, o.baseMs) : 500, sleep = o.sleep ?? (ms => waitForMs(ms));
  const wrapped: AppearanceRater = {
    id: r.id,
    async rate(subject, photos) {
      for (let i = 1; ; i++) {
        try { return await r.rate(subject, photos); } catch (e) {
          if (i >= attempts || !retryable(e)) throw e;
          o.log?.(`[photos] rater error (try ${i} of ${attempts}): ${(e as Error).message}`);
          await sleep(base * 2 ** (i - 1));
        }
      }
    },
    ...(r.rateWithReadiness
      ? {
          async rateWithReadiness(subject, photos) {
            for (let i = 1; ; i++) {
              try { return await r.rateWithReadiness!(subject, photos); } catch (e) {
                if (i >= attempts || !retryable(e)) throw e;
                o.log?.(`[photos] rater error (try ${i} of ${attempts}): ${(e as Error).message}`);
                await sleep(base * 2 ** (i - 1));
              }
            }
          },
        }
      : {}),
  };
  retried.set(wrapped, { inner: r, options: o });
  return wrapped;
}

export function sniffType(b: Uint8Array): PhotoType | undefined {
  if (b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "image/jpeg";
  if (b.length > 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47 && b[4] === 0x0d && b[5] === 0x0a && b[6] === 0x1a && b[7] === 0x0a) return "image/png";
  if (b.length > 12 && ascii(b, 0, 4) === "RIFF" && ascii(b, 8, 4) === "WEBP") return "image/webp";
  return undefined;
}
const ascii = (b: Uint8Array, at: number, n: number) => String.fromCharCode(...b.subarray(at, at + n));

export class BadImage extends Error {}

export function stripMetadata(b: Uint8Array, type: PhotoType, keepOrientation = true): Uint8Array {
  if (type === "image/jpeg") return stripJpeg(b, keepOrientation);
  if (type === "image/png") return stripPng(b, keepOrientation);
  return stripWebp(b, keepOrientation);
}

function orientationTiff(o: number): Uint8Array {
  return Uint8Array.of(0x4d, 0x4d, 0x00, 0x2a, 0, 0, 0, 0x08, 0x00, 0x01, 0x01, 0x12, 0x00, 0x03, 0, 0, 0, 0x01, 0x00, o, 0, 0, 0, 0, 0, 0);
}

function tiffOrientation(data: Uint8Array): number | undefined {
  return exifOrientation(ascii(data, 0, 6) === "Exif\0\0" ? data.subarray(6) : data);
}

const JPEG_KEEP = new Set([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf, 0xc4, 0xcc, 0xdb, 0xdc, 0xdd]);

function stripJpeg(b: Uint8Array, keepOrientation: boolean): Uint8Array {
  const out: Uint8Array[] = [b.subarray(0, 2)];
  let i = 2, scanned = false, jfif = false, exif = false;
  while (i < b.length) {
    if (b[i] !== 0xff) throw new BadImage("jpeg: marker expected");
    const m = b[i + 1]!;
    if (m === 0xd9) { if (!scanned) throw new BadImage("jpeg: no image data"); out.push(b.subarray(i, i + 2)); return concat(out); }
    if (m === 0xda) {
      if (i + 4 > b.length) throw new BadImage("jpeg: truncated");
      const len = (b[i + 2]! << 8) | b[i + 3]!;
      if (len < 2 || i + 2 + len > b.length) throw new BadImage("jpeg: bad segment");
      let j = i + 2 + len;
      while (j < b.length) {
        if (b[j] !== 0xff) { j++; continue; }
        const n = b[j + 1];
        if (n === undefined) { j++; break; }
        if (n === 0x00 || (n >= 0xd0 && n <= 0xd7)) { j += 2; continue; }
        if (n === 0xff) { j++; continue; }
        break;
      }
      out.push(b.subarray(i, Math.min(j, b.length)));
      scanned ||= j > i + 2 + len; i = j;
      continue;
    }
    if (m === 0x01 || (m >= 0xd0 && m <= 0xd7)) { out.push(b.subarray(i, i + 2)); i += 2; continue; }
    if (m === 0xff) { i += 1; continue; }
    if (i + 4 > b.length) throw new BadImage("jpeg: truncated");
    const len = (b[i + 2]! << 8) | b[i + 3]!;
    if (len < 2 || i + 2 + len > b.length) throw new BadImage("jpeg: bad segment");
    const payload = b.subarray(i + 4, i + 2 + len);
    if (JPEG_KEEP.has(m)) out.push(b.subarray(i, i + 2 + len));
    else if (m === 0xe0 && !jfif && payload.length >= 14 && ascii(payload, 0, 5) === "JFIF\0") {
      out.push(Uint8Array.of(0xff, 0xe0, 0x00, 0x10), payload.subarray(0, 12), Uint8Array.of(0, 0));
      jfif = true;
    } else if (m === 0xee && payload.length === 12 && ascii(payload, 0, 5) === "Adobe") out.push(b.subarray(i, i + 2 + len));
    else if (m === 0xe1 && !exif && payload.length >= 14 && ascii(payload, 0, 6) === "Exif\0\0") {
      exif = true;
      const o = keepOrientation ? exifOrientation(payload.subarray(6)) : undefined;
      if (o !== undefined) out.push(Uint8Array.of(0xff, 0xe1, 0x00, 0x22, 0x45, 0x78, 0x69, 0x66, 0, 0), orientationTiff(o));
    }
    i += 2 + len;
  }
  if (scanned) { out.push(Uint8Array.of(0xff, 0xd9)); return concat(out); }
  throw new BadImage("jpeg: no image data");
}

function exifOrientation(t: Uint8Array): number | undefined {
  const order = ascii(t, 0, 2);
  if (order !== "II" && order !== "MM") return undefined;
  const le = order === "II";
  const u16 = (at: number) => (at + 2 > t.length ? -1 : le ? t[at]! | (t[at + 1]! << 8) : (t[at]! << 8) | t[at + 1]!);
  const u32 = (at: number) => (at + 4 > t.length ? -1 : le ? (u16(at + 2) * 0x10000 + u16(at)) : (u16(at) * 0x10000 + u16(at + 2)));
  if (u16(2) !== 42) return undefined;
  const ifd = u32(4);
  if (ifd < 8) return undefined;
  const n = u16(ifd);
  for (let k = 0; k < n; k++) {
    const e = ifd + 2 + 12 * k;
    if (e + 12 > t.length) return undefined;
    if (u16(e) !== 0x0112) continue;
    const v = u16(e + 8);
    return u16(e + 2) === 3 && u32(e + 4) === 1 && v >= 2 && v <= 8 ? v : undefined;
  }
  return undefined;
}

const PNG_KEEP = new Set(["IHDR", "PLTE", "IDAT", "IEND", "tRNS", "gAMA", "sRGB"]);

function pngCrc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let k = 0; k < 8; k++) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function stripPng(b: Uint8Array, keepOrientation: boolean): Uint8Array {
  const out: Uint8Array[] = [b.subarray(0, 8)];
  let i = 8, end = false, first = true, exif = false;
  let hasImageData = false;
  while (i + 12 <= b.length) {
    const len = ((b[i]! << 24) >>> 0) + (b[i + 1]! << 16) + (b[i + 2]! << 8) + b[i + 3]!;
    const type = ascii(b, i + 4, 4);
    if (i + 12 + len > b.length) throw new BadImage("png: bad chunk");
    if (first && type !== "IHDR") throw new BadImage("png: IHDR must come first");
    if (type === "IHDR" && (!first || len !== 13)) throw new BadImage("png: IHDR must be one 13-byte chunk");
    if (type === "IEND" && len !== 0) throw new BadImage("png: IEND must be empty");
    first = false;
    if (type === "IDAT" && len > 0) hasImageData = true;
    if (PNG_KEEP.has(type)) out.push(b.subarray(i, i + 12 + len));
    else if (type === "eXIf" && !exif) {
      exif = true;
      const o = keepOrientation ? tiffOrientation(b.subarray(i + 8, i + 8 + len)) : undefined;
      if (o !== undefined) {
        const tiff = orientationTiff(o);
        const typed = concat([Uint8Array.of(0x65, 0x58, 0x49, 0x66), tiff]);
        const crc = pngCrc32(typed);
        out.push(Uint8Array.of(0, 0, 0, tiff.length), typed,
          Uint8Array.of((crc >>> 24) & 0xff, (crc >>> 16) & 0xff, (crc >>> 8) & 0xff, crc & 0xff));
      }
    }
    i += 12 + len;
    if (type === "IEND") { end = true; break; }
  }
  if (!end) throw new BadImage("png: no IEND");
  if (!hasImageData) throw new BadImage("png: no image data");
  return concat(out);
}

const WEBP_KEEP = new Set(["VP8 ", "VP8L", "VP8X", "ALPH", "ANIM", "ANMF"]);
const WEBP_FRAME_KEEP = new Set(["ALPH", "VP8 ", "VP8L"]);
interface WebpExifState { keep: boolean; seen: boolean; kept: boolean }

function riffChunks(b: Uint8Array, at: number, end: number, keep: Set<string>, seen: { image: boolean }, exif?: WebpExifState): Uint8Array[] {
  const chunks: Uint8Array[] = [];
  let i = at;
  while (i + 8 <= end) {
    const type = ascii(b, i, 4);
    const len = (b[i + 4]! | (b[i + 5]! << 8) | (b[i + 6]! << 16) | (b[i + 7]! << 24)) >>> 0;
    const padded = len + (len & 1);
    if (i + 8 + padded > end) throw new BadImage("webp: bad chunk");
    if ((type === "VP8 " || type === "VP8L") && len > 0) seen.image = true;
    if (type === "EXIF" && exif && !exif.seen) {
      exif.seen = true;
      const o = exif.keep ? tiffOrientation(b.subarray(i + 8, i + 8 + len)) : undefined;
      if (o !== undefined) {
        exif.kept = true;
        const tiff = orientationTiff(o);
        chunks.push(concat([Uint8Array.of(0x45, 0x58, 0x49, 0x46, tiff.length, 0, 0, 0), tiff]));
      }
    } else if (keep.has(type)) {
      if (type === "ANMF") {
        if (len < 16) throw new BadImage("webp: bad frame");
        const inner = concat(riffChunks(b, i + 24, i + 8 + len, WEBP_FRAME_KEEP, seen));
        const size = 16 + inner.length;
        const head = Uint8Array.from(b.subarray(i, i + 24));
        head[4] = size & 0xff; head[5] = (size >> 8) & 0xff; head[6] = (size >> 16) & 0xff; head[7] = (size >>> 24) & 0xff;
        chunks.push(head, inner);
      } else {
        const c = Uint8Array.from(b.subarray(i, i + 8 + Math.min(padded, end - i - 8)));
        if (type === "VP8X" && c.length > 8) c[8] = c[8]! & ~0x2c;
        chunks.push(c);
      }
    }
    i += 8 + padded;
  }
  return chunks;
}

function stripWebp(b: Uint8Array, keepOrientation: boolean): Uint8Array {
  const seen = { image: false };
  const exif: WebpExifState = { keep: keepOrientation, seen: false, kept: false };
  const chunks = riffChunks(b, 12, b.length, WEBP_KEEP, seen, exif);
  if (!seen.image) throw new BadImage("webp: no image data");
  if (exif.kept) {
    const vp8x = chunks.find(c => ascii(c, 0, 4) === "VP8X");
    if (vp8x && vp8x.length > 8) vp8x[8] = vp8x[8]! | 0x08;
    else {
      const at = chunks.findIndex(c => ascii(c, 0, 4) === "EXIF");
      if (at >= 0) chunks.splice(at, 1);
    }
  }
  const body = concat(chunks);
  const head = new Uint8Array(12);
  head.set(b.subarray(0, 12));
  const size = body.length + 4;
  head[4] = size & 0xff; head[5] = (size >> 8) & 0xff; head[6] = (size >> 16) & 0xff; head[7] = (size >>> 24) & 0xff;
  return concat([head, body]);
}

function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
}

export interface PhotoStorage {
  kind: "local" | "r2";
  put(key: string, bytes: Uint8Array, type: PhotoType): Promise<void>;
  get(key: string): Promise<Uint8Array | undefined>;
  delete(key: string): Promise<void>;
}
const KEY_RE = /^[a-f0-9]{48}$/;
const checkKey = (k: string) => { if (!KEY_RE.test(k)) throw new Error("bad photo key"); return k; };

export class LocalDiskPhotoStorage implements PhotoStorage {
  readonly kind = "local" as const;
  private readonly dir: string;
  constructor(dir: string) { this.dir = resolve(dir); }
  private path(key: string) { return join(this.dir, checkKey(key)); }
  async put(key: string, bytes: Uint8Array) {
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    await writeFile(this.path(key), bytes, { mode: 0o600 });
    await chmod(this.path(key), 0o600);
  }
  async get(key: string) { try { return new Uint8Array(await readFile(this.path(key))); } catch { return undefined; } }
  async delete(key: string) { await rm(this.path(key), { force: true }); }
}

export class R2PhotoStorage implements PhotoStorage {
  readonly kind = "r2" as const;
  private readonly s3: ObjectStore;
  constructor(o: { endpoint: string; bucket: string; accessKeyId: string; secretAccessKey: string }) {
    this.s3 = new ObjectStore({ endpoint: o.endpoint, bucket: o.bucket, accessKeyId: o.accessKeyId, secretAccessKey: o.secretAccessKey, region: "auto" });
  }
  async put(key: string, bytes: Uint8Array, type: PhotoType) { await this.s3.write(`photos/${checkKey(key)}`, bytes, { type }); }
  async get(key: string) {
    const f = this.s3.file(`photos/${checkKey(key)}`);
    try { return new Uint8Array(await f.arrayBuffer()); } catch (e) { if (objectMissing(e)) return undefined; throw e; }
  }
  async delete(key: string) { await this.s3.delete(`photos/${checkKey(key)}`); }
}
const objectMissing = (e: unknown) =>
  e instanceof Error && (e.name === "NoSuchKey" || (e as Error & { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode === 404);

export function photoStorageFromEnv(env: Record<string, string | undefined> = process.env): PhotoStorage | undefined {
  if (env.PHOTO_STORAGE === "r2") {
    const endpoint = env.R2_ENDPOINT ?? (env.R2_ACCOUNT_ID ? `https://${env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com` : undefined);
    const { R2_BUCKET: bucket, R2_ACCESS_KEY_ID: accessKeyId, R2_SECRET_ACCESS_KEY: secretAccessKey } = env;
    if (!endpoint || !bucket || !accessKeyId || !secretAccessKey) throw new Error("PHOTO_STORAGE=r2 needs R2_ENDPOINT (or R2_ACCOUNT_ID), R2_BUCKET, R2_ACCESS_KEY_ID and R2_SECRET_ACCESS_KEY");
    return new R2PhotoStorage({ endpoint, bucket, accessKeyId, secretAccessKey });
  }
  if (env.PHOTO_STORAGE === "local") {
    if (env.PLATFORM_ENV !== "dev") throw new Error("PHOTO_STORAGE=local is for PLATFORM_ENV=dev only");
    return new LocalDiskPhotoStorage(env.PHOTO_DIR ?? "runs/photos");
  }
  return undefined;
}

type PhotoAdmission = (tx?: SQL) => Promise<PhotoRefusal | undefined>;
interface PhotoChangeCursor { changedAt: string; id: PhotoRow["id"] }
interface UnfinishedPhoto { row: PhotoRow; reserved: boolean; hidden: boolean; changedAt: number; cursor: PhotoChangeCursor }
interface UnfinishedPhotoPage { limit: number; cutoff: number; after?: PhotoChangeCursor }
export interface PhotoHolder { personId: string; app: AppId }
export function photoSha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function isMissingBannedMediaTable(error: unknown): boolean {
  return (error as { code?: unknown } | null)?.code === "42P01";
}

export interface PhotoStore {
  reserve(r: PhotoRow, admit: PhotoAdmission): Promise<PhotoRefusal | undefined>;
  confirm(row: PhotoRow, at: number, admit: PhotoAdmission): Promise<boolean>;
  get(id: string): Promise<PhotoRow | undefined>;
  list(personId: string, app?: AppId): Promise<PhotoRow[]>;
  hide(personId: string, at: number, scope: { app?: AppId; id?: string; ownerLocked?: boolean }): Promise<PhotoRow[]>;
  delete(id: string): Promise<void>;
  unfinished(page: UnfinishedPhotoPage): Promise<UnfinishedPhoto[]>;
  holders(limit: number, at: number): Promise<PhotoHolder[]>;
  setLabel(personId: string, app: AppId, id: string, label: string | null): Promise<PhotoLabelResult>;
  isBannedMediaHash?(sha256Hex: string, tx?: SQL): Promise<boolean>;
  banMediaHashes?(hashes: readonly string[], personId: string | null, at: number, tx?: SQL): Promise<number>;
}
interface MemoryPhotoRow extends PhotoRow { storedAt: number | null; hiddenAt: number | null }
export class MemoryPhotoStore implements PhotoStore {
  readonly rows = new Map<string, MemoryPhotoRow>();
  readonly bannedMediaHashes = new Map<string, { personId: string | null; bannedAt: number }>();
  private readonly locks = new Map<string, Promise<unknown>>();
  private async locked<T>(personId: string, fn: () => Promise<T>): Promise<T> {
    const before = this.locks.get(personId) ?? Promise.resolve();
    const run = before.then(fn, fn);
    this.locks.set(personId, run.catch(() => undefined));
    return run;
  }
  private live(r: MemoryPhotoRow) { return r.storedAt !== null && r.hiddenAt === null; }
  private copy(r: MemoryPhotoRow): PhotoRow { const { storedAt: _s, hiddenAt: _h, ...row } = r; return { ...row }; }
  async reserve(r: PhotoRow, admit: PhotoAdmission) {
    return this.locked(r.personId, async () => {
      const refused = await admit();
      if (refused) return refused;
      if (this.rows.has(r.id)) throw new Error(`duplicate photo id ${r.id}`);
      const held = [...this.rows.values()].filter(x => x.personId === r.personId && x.hiddenAt === null).length;
      if (photoSlotsFull(held)) return "too_many";
      const last = Math.max(-Infinity, ...[...this.rows.values()].filter(x => x.personId === r.personId).map(x => x.createdAt));
      this.rows.set(r.id, { ...r, createdAt: Math.max(r.createdAt, last + 1), storedAt: null, hiddenAt: null });
      return undefined;
    });
  }
  async confirm(row: PhotoRow, at: number, admit: PhotoAdmission) {
    return this.locked(row.personId, async () => {
      const r = this.rows.get(row.id);
      if (!r || r.personId !== row.personId || r.app !== row.app || r.storedAt !== null || r.hiddenAt !== null || await admit()) return false;
      r.storedAt = at;
      return true;
    });
  }
  async get(id: string) { const r = this.rows.get(id); return r && this.live(r) ? this.copy(r) : undefined; }
  async list(personId: string, app?: AppId) {
    return [...this.rows.values()].filter(r => this.live(r) && r.personId === personId && (!app || r.app === app))
      .sort((a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : 1)).map(r => this.copy(r));
  }
  async hide(personId: string, at: number, scope: { app?: AppId; id?: string; ownerLocked?: boolean }) {
    return this.locked(personId, async () => {
      const hidden: PhotoRow[] = [];
      for (const r of this.rows.values()) {
        if (r.personId !== personId || (r.hiddenAt !== null && (!scope.ownerLocked || r.storedAt === null)) || (scope.app && r.app !== scope.app) || (scope.id && r.id !== scope.id)) continue;
        r.hiddenAt ??= at;
        if (r.storedAt !== null) hidden.push(this.copy(r));
      }
      return hidden;
    });
  }
  async delete(id: string) { this.rows.delete(id); }
  async unfinished({ limit, cutoff, after }: UnfinishedPhotoPage): Promise<UnfinishedPhoto[]> {
    const afterAt = after ? Date.parse(after.changedAt) : -Infinity;
    return [...this.rows.values()]
      .filter(r => r.storedAt === null || r.hiddenAt !== null)
      .map(r => {
        const changedAt = r.hiddenAt ?? r.createdAt;
        return { row: this.copy(r), reserved: r.storedAt === null, hidden: r.hiddenAt !== null, changedAt,
          cursor: { id: r.id, changedAt: new Date(changedAt).toISOString() } };
      })
      .filter(r => r.changedAt <= cutoff && (r.changedAt > afterAt || (r.changedAt === afterAt && r.row.id > (after?.id ?? ""))))
      .sort((a, b) => a.changedAt - b.changedAt || (a.row.id < b.row.id ? -1 : a.row.id === b.row.id ? 0 : 1))
      .slice(0, limit);
  }
  async holders(limit: number) {
    const seen = new Map<string, PhotoHolder>();
    for (const r of this.rows.values()) if (r.hiddenAt === null) seen.set(`${r.personId}:${r.app}`, { personId: r.personId, app: r.app });
    return [...seen.values()].slice(0, limit);
  }
  async setLabel(personId: string, app: AppId, id: string, label: string | null): Promise<PhotoLabelResult> {
    return this.locked(personId, async () => {
      const r = this.rows.get(id);
      if (!r || !this.live(r) || r.personId !== personId || r.app !== app) return "not_found";
      if (label !== null && [...this.rows.values()].some(x => x.id !== id && x.hiddenAt === null && x.personId === personId && x.app === app && x.label === label)) return "taken";
      r.label = label;
      return "ok";
    });
  }
  async isBannedMediaHash(sha256Hex: string): Promise<boolean> {
    return this.bannedMediaHashes.has(sha256Hex.trim().toLowerCase());
  }
  async banMediaHashes(hashes: readonly string[], personId: string | null, at: number): Promise<number> {
    let added = 0;
    for (const raw of hashes) {
      const hex = raw.trim().toLowerCase();
      if (!hex) continue;
      if (!this.bannedMediaHashes.has(hex)) added++;
      this.bannedMediaHashes.set(hex, { personId, bannedAt: at });
    }
    return added;
  }
}
const photoRow = (r: Record<string, any>): PhotoRow => ({
  id: r.id, personId: r.person_id, app: r.app_id, storageKey: r.storage_key, contentType: r.content_type, bytes: r.bytes, sha256: r.sha256,
  consentVersion: r.consent_version, createdAt: new Date(r.created_at).getTime(), label: r.label ?? null, batchId: r.batch_id ?? null,
});
export class PgPhotoStore implements PhotoStore {
  constructor(private readonly sql: SQL) {}
  async reserve(r: PhotoRow, admit: PhotoAdmission) {
    return this.sql.begin(async tx => {
      const [person] = await tx`select id from platform.people where id = ${r.personId}::uuid and deleted_at is null for update`;
      if (!person) return "adults_only" as const;
      await tx`select set_config('app.app_id', ${r.app}, true)`;
      const refused = await admit(tx);
      if (refused) return refused;
      const [held] = await tx<{ n: number }[]>`select count(*)::int as n from platform.photos where person_id = ${r.personId}::uuid and deleted_at is null`;
      if (photoSlotsFull(held?.n ?? 0)) return "too_many" as const;
      const [last] = await tx<{ at: Date | null }[]>`select max(created_at) as at from platform.photos where person_id = ${r.personId}::uuid`;
      const createdAt = Math.max(r.createdAt, last?.at ? new Date(last.at).getTime() + 1 : -Infinity);
      await tx`insert into platform.photos (id, person_id, app_id, storage_key, content_type, bytes, sha256, consent_version, created_at, stored_at, batch_id)
        values (${r.id}, ${r.personId}, ${r.app}, ${r.storageKey}, ${r.contentType}, ${r.bytes}, ${r.sha256}, ${r.consentVersion}, ${new Date(createdAt)}, null, ${r.batchId})`;
      return undefined;
    });
  }
  async confirm(row: PhotoRow, at: number, admit: PhotoAdmission) {
    return this.sql.begin(async tx => {
      const [person] = await tx`select id from platform.people where id = ${row.personId}::uuid and deleted_at is null for update`;
      if (!person) return false;
      await tx`select set_config('app.app_id', ${row.app}, true), set_config('app.age_as_of', ${new Date(at).toISOString()}, true)`;
      if (await admit(tx)) return false;
      return (await tx`update platform.photos set stored_at = ${new Date(at)}
        where id = ${row.id} and person_id = ${row.personId}::uuid and app_id = ${row.app}
          and stored_at is null and deleted_at is null returning id`).length === 1;
    });
  }
  async get(id: string) {
    const [r] = await this.sql`select * from platform.photos where id = ${id} and stored_at is not null and deleted_at is null`;
    return r ? photoRow(r) : undefined;
  }
  async list(personId: string, app?: AppId, lock = false) {
    const rows = app
      ? await this.sql`select * from platform.photos where person_id = ${personId}::uuid and app_id = ${app} and stored_at is not null and deleted_at is null
        order by created_at, id ${lock ? this.sql`for share` : this.sql``}`
      : await this.sql`select * from platform.photos where person_id = ${personId}::uuid and stored_at is not null and deleted_at is null order by created_at, id`;
    return (rows as Record<string, any>[]).map(photoRow);
  }
  async hide(personId: string, at: number, scope: { app?: AppId; id?: string; ownerLocked?: boolean }) {
    return this.sql.begin(async tx => {
      if (!scope.ownerLocked) await tx`select id from platform.people where id = ${personId}::uuid for update`;
      const rows = await tx`update platform.photos set deleted_at = coalesce(deleted_at, ${new Date(at)})
        where person_id = ${personId}::uuid
          and (deleted_at is null ${scope.ownerLocked ? tx`or stored_at is not null` : tx``})
          ${scope.app ? tx`and app_id = ${scope.app}` : tx``} ${scope.id ? tx`and id = ${scope.id}` : tx``}
        returning *`;
      return (rows as Record<string, any>[]).filter(r => r.stored_at !== null).map(photoRow)
        .sort((a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : 1));
    });
  }
  async delete(id: string) { await this.sql`delete from platform.photos where id = ${id}`; }
  async setLabel(personId: string, app: AppId, id: string, label: string | null): Promise<PhotoLabelResult> {
    try {
      const rows = await this.sql`update platform.photos set label = ${label}
        where id = ${id} and person_id = ${personId}::uuid and app_id = ${app} and stored_at is not null and deleted_at is null returning id`;
      return rows.length === 1 ? "ok" : "not_found";
    } catch (e) {
      if ((e as { code?: unknown }).code === "23505") return "taken";
      throw e;
    }
  }
  async unfinished({ limit, cutoff, after }: UnfinishedPhotoPage): Promise<UnfinishedPhoto[]> {
    const rows = await this.sql`select *, coalesce(deleted_at, created_at)::text as exact_changed_at from platform.photos
      where (stored_at is null or deleted_at is not null) and coalesce(deleted_at, created_at) <= ${new Date(cutoff)}
      ${after ? this.sql`and (coalesce(deleted_at, created_at), id) > (${after.changedAt}::timestamptz, ${after.id})` : this.sql``}
      order by coalesce(deleted_at, created_at), id limit ${limit}`;
    return (rows as Record<string, any>[]).map(r => ({
      row: photoRow(r), reserved: r.stored_at === null, hidden: r.deleted_at !== null,
      changedAt: new Date(r.deleted_at ?? r.created_at).getTime(),
      cursor: { changedAt: r.exact_changed_at, id: r.id },
    }));
  }
  async holders(limit: number, at: number) {
    const out: PhotoHolder[] = [];
    let after = { personId: "", app: "" };
    for (;;) {
      const rows = await this.sql<Record<string, any>[]>`select distinct on (ph.person_id::text, ph.app_id) ph.person_id::text as holder_id, ph.app_id as holder_app,
          m.state as membership_state, p.*, ${ageFloorColumns(this.sql)}
        from platform.photos ph
        left join platform.people p on p.id = ph.person_id
        left join platform.age_floor f on f.phone_hash = p.phone_hash
        left join platform.memberships m on m.person_id = ph.person_id and m.app_id = ph.app_id
        where ph.deleted_at is null and (ph.person_id::text, ph.app_id) > (${after.personId}, ${after.app})
        order by ph.person_id::text, ph.app_id limit ${HOLDER_PAGE}`;
      for (const r of rows) {
        const standing = ageStandingOf(r);
        const live = !!standing.person && standing.person.deletedAt === null && canBeMatched(effectiveAgeAt(standing, at))
          && LIVE_MEMBERSHIP.includes(r.membership_state);
        if (!live) out.push({ personId: r.holder_id, app: r.holder_app });
        if (out.length >= limit) return out;
      }
      if (rows.length < HOLDER_PAGE) return out;
      const last = rows[rows.length - 1]!;
      after = { personId: last.holder_id, app: last.holder_app };
    }
  }
  async isBannedMediaHash(sha256Hex: string, tx?: SQL): Promise<boolean> {
    const hex = sha256Hex.trim().toLowerCase();
    if (!hex) return false;
    const db = tx ?? this.sql;
    try {
      const [row] = await db<{ hit: number }[]>`select 1 as hit from platform.banned_media_hashes where sha256_hex = ${hex} limit 1`;
      return !!row;
    } catch (e) {
      if (isMissingBannedMediaTable(e)) return false;
      throw e;
    }
  }
  async banMediaHashes(hashes: readonly string[], personId: string | null, at: number, tx?: SQL): Promise<number> {
    const clean = [...new Set(hashes.map(h => h.trim().toLowerCase()).filter(Boolean))];
    if (!clean.length) return 0;
    const db = tx ?? this.sql;
    let written = 0;
    try {
      for (const hex of clean) {
        const res = await db`insert into platform.banned_media_hashes (sha256_hex, person_id, banned_at)
          values (${hex}, ${personId}, ${at})
          on conflict (sha256_hex) do update set person_id = coalesce(platform.banned_media_hashes.person_id, excluded.person_id)
          returning sha256_hex`;
        if (res.length) written++;
      }
    } catch (e) {
      if (isMissingBannedMediaTable(e)) return 0;
      throw e;
    }
    return written;
  }
}

export type PhotoRefusal = "photos_off" | "app_not_allowed" | "consent_required" | "adults_only" | "not_verified" | "banned" | "too_large" | "bad_type" | "bad_image" | "too_many" | "not_found" | "not_member" | "photo_set_changed";
export const LIVE_MEMBERSHIP: readonly MembershipState[] = ["active", "paused", "onboarding"];
const SWEEP_BATCH = 64;
const HOLDER_PAGE = 512;
export type PhotoResult<T> = { ok: true; value: T } | { ok: false; reason: PhotoRefusal };

function ratingRows(rows: PhotoRow[]): PhotoRow[] {
  return rows.filter(row => row.bytes <= RATER_MAX_BYTES).slice(-RATER_MAX_PHOTOS);
}

type RatingWriteResult = { discard: () => Promise<void> } | { refused: PhotoRefusal } | void;

export interface PhotoServiceOptions {
  people: PeopleStore;
  meta: PhotoStore;
  storage?: PhotoStorage;
  signingKey: string;
  now?: () => number;
  rater?: PhotoRater;
  eligible?: (personId: string, app: AppId, tx?: SQL) => Promise<boolean>;
  banned?: (personId: string, tx?: SQL) => Promise<boolean>;
  onRating?: (personId: string, app: AppId, score: AppearanceScore, subject: RatingSubject, selected: string[]) => Promise<RatingWriteResult>;
  onReadiness?: (personId: string, app: AppId, diagnostic: PhotoReadinessDiagnostic, subject: RatingSubject, selected: string[]) => Promise<void>;
  onRemoved?: (personId: string, app: AppId, photoId: string) => Promise<void>;
  log?: (s: string) => void;
}

export class PhotoService {
  private readonly now: () => number;
  constructor(private readonly o: PhotoServiceOptions) { this.now = o.now ?? Date.now; }
  get enabled() { return !!this.o.storage; }
  get rating() { return !!this.o.rater; }

  private async adultNow(people: PeopleStore, personId: string): Promise<{ live: boolean; adult: boolean }> {
    const standing = await people.ageStanding(personId, null);
    const live = !!standing.person && standing.person.deletedAt === null;
    const age = effectiveAgeAt(standing, this.now());
    return { live, adult: live && age !== undefined && canBeMatched(age) && domainAllowsPhotos("Love", age) };
  }

  private async photoAppAllowed(personId: string, app: AppId, tx?: SQL): Promise<boolean> {
    if (isLoveDomain(app)) return true;
    if (app !== "ntwrk") return false;
    const people = tx ? new PgPeopleStore(tx) : this.o.people;
    const domains = await people.listMemberDomains(personId);
    return domains.some(d => d.domain === "love" && d.enabled);
  }

  async adult(personId: string, app: AppId, tx?: SQL): Promise<PhotoRefusal | undefined> {
    const people = tx ? new PgPeopleStore(tx) : this.o.people;
    const { adult } = await this.adultNow(people, personId);
    if (!photoSubjectAllowed(adult, await people.minorSignalOpen(personId))) return "adults_only";
    if (!(await (this.o.eligible?.(personId, app, tx) ?? Promise.resolve(false)))) return "not_verified";
    return undefined;
  }

  async mayTake(personId: string, app: AppId, tx?: SQL): Promise<PhotoRefusal | undefined> {
    if (!this.o.storage) return "photos_off";
    if (!(await this.photoAppAllowed(personId, app, tx))) return "app_not_allowed";
    if (await (this.o.banned?.(personId, tx) ?? Promise.resolve(false))) return "banned";
    return this.adult(personId, app, tx);
  }

  async upload(personId: string, app: AppId, input: Uint8Array, consentVersion: string | undefined, holderRefused?: () => Promise<boolean>, batchId: string = newPhotoBatchId()): Promise<PhotoResult<{ id: string }>> {
    if (!this.o.storage) return { ok: false, reason: "photos_off" };
    const appAllowed = await this.photoAppAllowed(personId, app);
    let change = stepPhotoChange(photoChangeInitial, {
      type: "beginUpload", appAllowed, consentCurrent: consentVersion === PHOTO_CONSENT.version,
    });
    if (change.phase === "UnsupportedApp") return { ok: false, reason: "app_not_allowed" };
    if (change.phase === "ConsentMissing") return { ok: false, reason: "consent_required" };
    const who = (await this.mayTake(personId, app)) ?? (holderRefused && (await holderRefused()) ? "not_member" : undefined);
    change = stepPhotoChange(change, { type: "checkUploader", eligible: who === undefined });
    if (!canScreenFile(change)) return { ok: false, reason: who ?? "adults_only" };
    const tooLarge = input.length > PHOTO_MAX_BYTES;
    const type = tooLarge ? undefined : sniffType(input);
    change = stepPhotoChange(change, { type: "screenFile", tooLarge, typeKnown: type !== undefined });
    if (change.phase === "SizeExceeded") return { ok: false, reason: "too_large" };
    if (!type || !canCheckSlots(change)) return { ok: false, reason: "bad_type" };
    const count = (await this.o.meta.list(personId)).length;
    change = stepPhotoChange(change, { type: "checkSlots", available: !photoSlotsFull(count) });
    if (!canCleanImage(change)) return { ok: false, reason: "too_many" };
    let bytes: Uint8Array | undefined;
    try { bytes = stripMetadata(input, type); } catch { bytes = undefined; }
    change = stepPhotoChange(change, { type: "cleanImage", cleaned: bytes !== undefined });
    if (!bytes || !canReserveRow(change)) return { ok: false, reason: "bad_image" };
    const id = newPhotoId();
    const key = randomBytes(24).toString("hex");
    if (!/^[a-f0-9]{32}$/.test(batchId)) throw new Error("bad photo batch id");
    const rawHash = photoSha256Hex(input);
    const cleanHash = photoSha256Hex(bytes);
    const plainHash = photoSha256Hex(stripMetadata(input, type, false));
    const hashBanned = async (tx?: SQL): Promise<boolean> => {
      if (!this.o.meta.isBannedMediaHash) return false;
      if (await this.o.meta.isBannedMediaHash(cleanHash, tx)) return true;
      if (plainHash !== cleanHash && (await this.o.meta.isBannedMediaHash(plainHash, tx))) return true;
      return rawHash !== cleanHash && (await this.o.meta.isBannedMediaHash(rawHash, tx));
    };
    if (await hashBanned()) return { ok: false, reason: "banned" };
    const row: PhotoRow = { id, personId, app, storageKey: key, contentType: type, bytes: bytes.length, sha256: cleanHash, consentVersion: PHOTO_CONSENT.version, createdAt: this.now(), label: null, batchId };
    const reserved = await this.o.meta.reserve(row, async tx => (await this.ratingRefusal(personId, app, undefined, tx)) ?? ((await hashBanned(tx)) ? "banned" : undefined));
    change = stepPhotoChange(change, { type: "reserveRow", admitted: reserved === undefined });
    if (!canRecordUploadBytes(change)) return { ok: false, reason: reserved ?? "not_member" };
    await this.o.storage.put(key, bytes, type);
    change = stepPhotoChange(change, { type: "recordUploadBytes" });
    if (!canRecordUploadRow(change)) throw new Error("photo bytes did not advance the upload");
    const confirmed = await this.o.meta.confirm(row, this.now(), tx => this.ratingRefusal(personId, app, undefined, tx));
    change = stepPhotoChange(change, { type: "recordUploadRow", confirmed });
    if (canRecordUploadDiscard(change)) {
      await this.o.storage.delete(key);
      await this.o.meta.delete(id);
      change = stepPhotoChange(change, { type: "recordUploadDiscard" });
      return { ok: false, reason: change.phase === "ChangeRefused" ? (await this.ratingRefusal(personId, app)) ?? "not_member" : "not_member" };
    }
    if (!(await this.finishPhotoChange(change, personId, app))) throw new Error("photo upload did not complete");
    return { ok: true, value: { id } };
  }

  private async ratingRefusal(personId: string, app: AppId, photoIds?: readonly string[], tx?: SQL): Promise<PhotoRefusal | undefined> {
    const who = await this.mayTake(personId, app, tx);
    if (who) return who;
    const m = await (tx ? new PgPeopleStore(tx) : this.o.people).getMembership(personId, app);
    if (!m || !LIVE_MEMBERSHIP.includes(m.state)) return "not_member";
    if (photoIds) for (const id of photoIds) { const r = await (tx ? new PgPhotoStore(tx) : this.o.meta).get(id); if (!r || r.personId !== personId || r.app !== app) return "not_found"; }
    return undefined;
  }

  async ratingSelectionRefusal(personId: string, app: AppId, selected: string[], tx?: SQL): Promise<PhotoRefusal | undefined> {
    const refusal = await this.ratingRefusal(personId, app, undefined, tx);
    if (refusal) return refusal;
    const rows = await (tx ? new PgPhotoStore(tx).list(personId, app, true) : this.o.meta.list(personId, app));
    if (ratingPhotoSelectionCurrent(selected, ratingRows(rows).map(row => row.id))) return;
    return selected.some(id => !rows.some(row => row.id === id)) ? "not_found" : "photo_set_changed";
  }

  async rate(personId: string, app: AppId): Promise<{ rated: boolean; refused?: PhotoRefusal }> {
    const rater = this.o.rater;
    if (!rater || !this.o.storage) return { rated: false };
    const who = await this.ratingRefusal(personId, app);
    let attempt = stepRating(ratingInitial, { type: "screenSubject", eligible: who === undefined });
    if (!canSupplyPhotos(attempt)) return { rated: false, refused: who };
    const age = effectiveAgeAt(await this.o.people.ageStanding(personId, null), this.now());
    if (age === undefined || !canBeMatched(age)) return { rated: false, refused: "adults_only" };
    const subject: RatingSubject = { age, ageVerified: true };
    const rows = ratingRows(await this.o.meta.list(personId, app));
    const selected = rows.map(row => row.id);
    const photos: { id: string; bytes: Uint8Array }[] = [];
    for (const r of rows) { const bytes = await this.o.storage.get(r.storageKey); if (bytes) photos.push({ id: r.id, bytes }); }
    const ready = photos.length && photos.length === rows.length ? await this.ratingSelectionRefusal(personId, app, selected) : "not_found";
    attempt = stepRating(attempt, { type: "supplyPhotos", hasPhotos: ready === undefined });
    if (!canReceiveScore(attempt)) return { rated: false, refused: ready };
    const outcome = rater.rateWithReadiness
      ? await rater.rateWithReadiness(subject, photos)
      : { score: await rater.rate(subject, photos), readiness: null };
    const s = outcome.score;
    const readiness = outcome.readiness;
    if (readiness && this.o.onReadiness) {
      const readinessChanged = await this.ratingSelectionRefusal(personId, app, selected);
      if (readinessChanged === undefined) {
        await this.o.onReadiness(personId, app, readiness, subject, selected).catch(e => {
          this.o.log?.(`[photos] readiness write skipped: ${(e as Error).message}`);
        });
      }
    }
    attempt = stepRating(attempt, { type: "receiveScore", hasScore: !!s });
    if (!s || !canCheckReturnedScore(attempt)) return { rated: false };
    const changed = await this.ratingSelectionRefusal(personId, app, selected);
    attempt = stepRating(attempt, { type: "checkReturnedScore", eligible: changed === undefined });
    if (!canRecordScoreWrite(attempt)) {
      this.o.log?.(`[photos] rating discarded: ${changed} while the rater ran`);
      return { rated: false, refused: changed };
    }
    const write = await this.o.onRating?.(personId, app, s, subject, selected);
    const refused = write && "refused" in write ? write.refused : undefined;
    attempt = stepRating(attempt, { type: "recordScoreWrite", committed: refused === undefined });
    if (!canCheckWrittenScore(attempt)) return { rated: false, refused };
    const late = await this.ratingSelectionRefusal(personId, app, selected);
    attempt = stepRating(attempt, { type: "checkWrittenScore", eligible: late === undefined });
    if (canRecordScoreRemoval(attempt)) {
      this.o.log?.(`[photos] rating dropped: ${late} while it was written`);
      if (write && "discard" in write) await write.discard();
      else await this.o.onRemoved?.(personId, app, photos[0]!.id);
      attempt = stepRating(attempt, { type: "recordScoreRemoval" });
    }
    const rated = attempt.phase === "RatingKept";
    return late === undefined ? { rated } : { rated, refused: late };
  }

  async relayPhoto(personId: string, app: AppId, id: string, expected?: { sha256: string; bytes: number; contentType: PhotoType }, tx?: SQL): Promise<PhotoRow | undefined> {
    if (await this.ratingRefusal(personId, app, [id], tx)) return;
    const row = await (tx ? new PgPhotoStore(tx) : this.o.meta).get(id);
    if (!row || row.personId !== personId || row.app !== app) return;
    if (expected && (row.sha256 !== expected.sha256 || row.bytes !== expected.bytes || row.contentType !== expected.contentType)) return;
    return row;
  }
  async relayBytes(personId: string, app: AppId, id: string, expected: { sha256: string; bytes: number; contentType: PhotoType }, tx?: SQL) {
    const row = await this.relayPhoto(personId, app, id, expected, tx);
    if (!row || !this.o.storage) return;
    const bytes = await this.o.storage.get(row.storageKey);
    if (!bytes || bytes.length !== expected.bytes || sniffType(bytes) !== expected.contentType || createHash("sha256").update(bytes).digest("hex") !== expected.sha256) return;
    if (!(await this.relayPhoto(personId, app, id, expected, tx))) return;
    return { bytes, contentType: row.contentType };
  }

  async list(personId: string, app: AppId) { return (await this.o.meta.list(personId, app)).map(r => ({ id: r.id, createdAt: r.createdAt, bytes: r.bytes, contentType: r.contentType })); }

  async rows(personId: string, app: AppId, tx?: SQL): Promise<PhotoRow[]> { return (tx ? new PgPhotoStore(tx) : this.o.meta).list(personId, app); }

  async setLabel(personId: string, app: AppId, id: string, label: string | null): Promise<PhotoLabelResult | "invalid"> {
    if (label !== null && (label.length > PHOTO_LABEL_MAX || !PHOTO_LABEL.test(label))) return "invalid";
    if (await this.mayTake(personId, app)) return "not_found";
    return this.o.meta.setLabel(personId, app, id, label);
  }

  async remove(personId: string, app: AppId, id: string): Promise<boolean> {
    const [row] = await this.o.meta.hide(personId, this.now(), { app, id });
    return row?.id === id ? this.erasePhoto(row, personId, app, true) : false;
  }

  async banMediaForPerson(personId: string, tx?: SQL): Promise<number> {
    if (!this.o.meta.banMediaHashes) return 0;
    const rows = await (tx ? new PgPhotoStore(tx) : this.o.meta).list(personId);
    const hashes = rows.map(r => r.sha256).filter(Boolean);
    if (!hashes.length) return 0;
    return this.o.meta.banMediaHashes(hashes, personId, this.now(), tx);
  }

  async deleteFor(personId: string, app?: AppId, ownerLocked: boolean | { personLocked?: boolean } = false): Promise<number> {
    const locked = typeof ownerLocked === "boolean" ? ownerLocked : ownerLocked.personLocked === true;
    const rows = await this.o.meta.hide(personId, this.now(), { app, ownerLocked: locked });
    let removed = 0;
    for (const r of rows) if (await this.erasePhoto(r, personId, app, false)) removed++;
    if (removed) this.o.log?.(`[photos] deleted ${removed} photo(s)${app ? ` on ${app}` : ""}`);
    return removed;
  }

  private async erasePhoto(row: PhotoRow, personId: string, app: AppId | undefined, rerate: boolean): Promise<boolean> {
    let change = stepPhotoChange(photoChangeInitial, {
      type: "beginRemoval", owned: row.personId === personId && (app === undefined || row.app === app), rerate,
    });
    if (!canRecordRatingClear(change)) return false;
    await this.o.onRemoved?.(personId, row.app, row.id);
    change = stepPhotoChange(change, { type: "recordRatingClear" });
    if (!canRecordRemovedBytes(change)) return false;
    await this.o.storage?.delete(row.storageKey);
    change = stepPhotoChange(change, { type: "recordRemovedBytes" });
    if (!canRecordRemovedRow(change)) return false;
    await this.o.meta.delete(row.id);
    change = stepPhotoChange(change, { type: "recordRemovedRow" });
    return this.finishPhotoChange(change, personId, row.app);
  }

  async holdAllowed(personId: string, app: AppId): Promise<boolean> {
    const { live, adult } = await this.adultNow(this.o.people, personId);
    const m = await this.o.people.getMembership(personId, app);
    const appAdultCheckPassed = await (this.o.eligible?.(personId, app) ?? Promise.resolve(false));
    return photoHoldAllowed(live, adult, appAdultCheckPassed, !!m && LIVE_MEMBERSHIP.includes(m.state));
  }

  async ratingAllowed(personId: string, app: AppId): Promise<boolean> {
    return ratingHoldAllowed(await this.holdAllowed(personId, app), (await this.o.meta.list(personId, app)).length);
  }

  async sweep(candidates: readonly PhotoHolder[] = []): Promise<{ finished: number; erased: number; failed: number }> {
    const at = this.now(), rerate = new Map<string, PhotoHolder>();
    let finished = 0, erased = 0, failed = 0;
    const attempt = async (what: string, step: () => Promise<void>) => {
      try { await step(); } catch (e) { failed++; this.o.log?.(`[photos] sweep: ${what} failed and waits for the next tick: ${(e as Error).message}`); }
    };
    const cutoff = at - photoChangeStaleMs;
    let after: PhotoChangeCursor | undefined;
    for (;;) {
      const batch = await this.o.meta.unfinished({ limit: SWEEP_BATCH, cutoff, after });
      for (const u of batch) {
        if (!unfinishedPhotoDue(u.reserved, u.hidden, u.changedAt, at)) continue;
        await attempt(`photo ${u.row.id}`, async () => {
          if (!u.reserved) await this.o.onRemoved?.(u.row.personId, u.row.app, u.row.id);
          await this.o.storage?.delete(u.row.storageKey);
          await this.o.meta.delete(u.row.id);
          if (!u.reserved) rerate.set(`${u.row.personId}:${u.row.app}`, { personId: u.row.personId, app: u.row.app });
          finished++;
        });
      }
      if (batch.length < SWEEP_BATCH) break;
      after = batch[batch.length - 1]!.cursor;
    }
    for (const h of rerate.values()) await this.rate(h.personId, h.app).catch(e => this.o.log?.(`[photos] rating failed: ${(e as Error).message}`));
    const holders = new Map<string, PhotoHolder>();
    for (const h of [...(await this.o.meta.holders(SWEEP_BATCH, at)), ...candidates]) holders.set(`${h.personId}:${h.app}`, h);
    for (const h of holders.values()) {
      await attempt(`holder ${h.personId} on ${h.app}`, async () => {
        if (!(await this.holdAllowed(h.personId, h.app))) erased += await this.deleteFor(h.personId, h.app);
      });
    }
    if (finished || erased || failed) this.o.log?.(`[photos] sweep finished ${finished} change(s), erased ${erased} photo(s), ${failed} failed`);
    return { finished, erased, failed };
  }

  private async finishPhotoChange(change: PhotoChange, personId: string, app: AppId): Promise<boolean> {
    if (!canFinishRerate(change)) return change.phase === "ChangeFinished";
    await this.rate(personId, app).catch(e => this.o.log?.(`[photos] rating failed: ${(e as Error).message}`));
    return stepPhotoChange(change, { type: "finishRerate" }).phase === "ChangeFinished";
  }

  async staffLinks(personId: string, app: AppId, base: string): Promise<PhotoResult<{ id: string; url: string; expiresAt: number }[]>> {
    if (!this.o.storage) return { ok: false, reason: "photos_off" };
    const who = await this.adult(personId, app);
    if (who) return { ok: false, reason: "adults_only" };
    const exp = this.now() + PHOTO_VIEW_TTL_MS;
    const rows = await this.o.meta.list(personId, app);
    return { ok: true, value: rows.map(r => ({ id: r.id, url: `${base.replace(/\/+$/, "")}/api/photos/view/${r.id}?exp=${exp}&sig=${this.sign(r.id, exp)}`, expiresAt: exp })) };
  }

  private sign(id: string, exp: number) { return createHmac("sha256", `photo-view:${this.o.signingKey}`).update(`${id}.${exp}`).digest("base64url"); }

  async view(id: string, exp: number, sig: string): Promise<{ bytes: Uint8Array; contentType: PhotoType } | undefined> {
    if (!this.o.storage || !Number.isFinite(exp) || exp < this.now() || exp > this.now() + PHOTO_VIEW_TTL_MS) return undefined;
    const want = Buffer.from(this.sign(id, exp)), got = Buffer.from(sig);
    if (want.length !== got.length || !timingSafeEqual(want, got)) return undefined;
    const r = await this.o.meta.get(id);
    if (!r || (await this.adult(r.personId, r.app))) return undefined;
    const bytes = await this.o.storage.get(r.storageKey);
    return bytes && { bytes, contentType: r.contentType };
  }

  async route(req: Request, path: string, app: AppId, who: () => Promise<string | null | "unauthorized">): Promise<Response | undefined> {
    if (path !== "/api/photos" && !path.startsWith("/api/photos/")) return undefined;
    const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff" } });
    const refuse = (reason: PhotoRefusal) => json(reason === "photos_off" ? 503 : reason === "too_large" ? 413 : reason === "adults_only" || reason === "not_verified" || reason === "banned" ? 403 : reason === "not_found" ? 404 : 400, { ok: false, error: reason === "banned" ? "review" : reason });
    if (req.method === "GET" && path === "/api/photos/consent") return json(200, { ...PHOTO_CONSENT, apps: PHOTO_APPS });
    const view = /^\/api\/photos\/view\/(ph_[a-f0-9]{24})$/.exec(path);
    if (view && req.method === "GET") {
      const u = new URL(req.url);
      const v = await this.view(view[1]!, Number(u.searchParams.get("exp")), u.searchParams.get("sig") ?? "");
      if (!v) return json(404, { ok: false, error: "not_found" });
      return new Response(v.bytes as unknown as BodyInit, { status: 200, headers: { "content-type": v.contentType, "cache-control": "no-store, private", "x-content-type-options": "nosniff", "content-security-policy": "default-src 'none'", "referrer-policy": "no-referrer", "content-disposition": "inline" } });
    }
    if (!this.enabled) return refuse("photos_off");
    const person = await who();
    if (person === "unauthorized") return json(401, { ok: false, error: "unauthorized" });
    if (!person) return refuse("adults_only");
    if (req.method === "GET" && path === "/api/photos") return json(200, { ok: true, eligible: (await this.mayTake(person, app)) === undefined, photos: await this.list(person, app) });
    if (req.method === "POST" && path === "/api/photos") {
      const buf = await readCapped(req, PHOTO_MAX_BYTES);
      if (buf === "too_large") return refuse("too_large");
      const r = await this.upload(person, app, buf, req.headers.get("x-photo-consent") ?? undefined);
      return r.ok ? json(200, { ok: true, id: r.value.id }) : refuse(r.reason);
    }
    if (req.method === "POST" && path === "/api/photos/delete") {
      const raw = await readCappedText(req, 16 * 1024);
      if (raw === "too_large") return refuse("too_large");
      let id: unknown;
      try { id = (JSON.parse(raw) as Record<string, unknown>)?.id; } catch { id = undefined; }
      if (typeof id !== "string" || !/^ph_[a-f0-9]{24}$/.test(id)) return json(400, { ok: false, error: "invalid" });
      return (await this.remove(person, app, id)) ? json(200, { ok: true }) : refuse("not_found");
    }
    return json(404, { ok: false, error: "not_found" });
  }
}

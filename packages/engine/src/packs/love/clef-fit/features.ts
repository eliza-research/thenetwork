// Feature extraction for fitting: run Clef over a folder of CONSENTED photos of VERIFIED ADULTS and
// cache the answers as feature rows (one JSONL row per photo). File access and the rater are injected
// (packages/sim/clef-fit.ts wires the file system and WorkersAIClefRater); this module never touches the
// network itself, and nothing here runs in `pnpm run sim` except against a fake fetch.
//
// Eligibility (checked BEFORE a photo is read): a consent-manifest row for the photo with a consent
// reference, an age, and ageVerified === true, passing `canRatePhotos`. Photos a rater flagged in the
// label file are skipped too. The rater's own `features()` repeats the adults-only check.
import { canRatePhotos, type RatingSubject } from "../appearance.ts";
import { CLEF_MODEL_IDS, CLEF_PRICE_PER_M_INPUT, type ClefModel } from "../clef.ts";

/** One consent-manifest row (JSONL), kept by the operator next to the signed releases. */
export interface ManifestRow { photo: string; subject: string; age: number; ageVerified: boolean; consent: string }
export interface FeatureCacheRow { id: string; sha256: string; model: string; x: Record<string, number>; confidence: number; extractedAt: string }

/** Clef token sizes per photo (Cloudflare's published figures, archived 2026-10-08 love pack report I4.1); prices live in clef.ts. */
export { CLEF_PRICE_PER_M_INPUT };
export const CLEF_TOKENS_PER_PHOTO = Object.freeze({ image: Object.freeze([1000, 1300] as const), questions: 500 });
const MAX_CLEF_PHOTO_BYTES = 4 * 1024 * 1024;

export function estimateCost(photos: number, model: ClefModel): { photos: number; tokens: [number, number]; usd: [number, number]; model: string } {
  if (!Number.isSafeInteger(photos) || photos < 0) {
    throw new RangeError(`photos must be a non-negative safe integer, got ${photos}`);
  }
  if (!Object.hasOwn(CLEF_PRICE_PER_M_INPUT, model) || !Object.hasOwn(CLEF_MODEL_IDS, model)) {
    throw new RangeError(`unknown Clef model: ${String(model)}`);
  }
  const lo = photos * (CLEF_TOKENS_PER_PHOTO.image[0] + CLEF_TOKENS_PER_PHOTO.questions), hi = photos * (CLEF_TOKENS_PER_PHOTO.image[1] + CLEF_TOKENS_PER_PHOTO.questions);
  const p = CLEF_PRICE_PER_M_INPUT[model] / 1e6;
  return { photos, tokens: [lo, hi], usd: [lo * p, hi * p], model: CLEF_MODEL_IDS[model] };
}

export type SkipReason = "no manifest row" | "no consent reference" | "not a verified adult" | "flagged by a rater" | "cached" | "invalid size" | "over 4 MiB";
export interface ExtractionPlan {
  todo: { id: string; subject: RatingSubject; bytes: number }[];
  skipped: Record<SkipReason, string[]>;
}

/** Decide which photos to send, without reading any photo's bytes. */
export function planExtraction(photos: readonly { id: string; bytes: number; sha256?: string }[], manifest: ReadonlyMap<string, ManifestRow>, o: { cache?: ReadonlyMap<string, FeatureCacheRow>; flagged?: ReadonlySet<string>; model: ClefModel }): ExtractionPlan {
  const skipped: ExtractionPlan["skipped"] = { "no manifest row": [], "no consent reference": [], "not a verified adult": [], "flagged by a rater": [], cached: [], "invalid size": [], "over 4 MiB": [] };
  const todo: ExtractionPlan["todo"] = [];
  const seen = new Set<string>();
  for (const p of [...photos].sort((a, b) => (a.id < b.id ? -1 : 1))) {
    if (seen.has(p.id)) continue;
    seen.add(p.id);
    const m = manifest.get(p.id);
    if (!m) { skipped["no manifest row"].push(p.id); continue; }
    if (!m.consent || typeof m.consent !== "string") { skipped["no consent reference"].push(p.id); continue; }
    const subject: RatingSubject = { age: Number(m.age), ageVerified: m.ageVerified === true };
    if (m.ageVerified !== true || !canRatePhotos(subject)) { skipped["not a verified adult"].push(p.id); continue; }
    if (o.flagged?.has(p.id)) { skipped["flagged by a rater"].push(p.id); continue; }
    if (!Number.isFinite(p.bytes) || p.bytes <= 0) { skipped["invalid size"].push(p.id); continue; }
    if (p.bytes > MAX_CLEF_PHOTO_BYTES) { skipped["over 4 MiB"].push(p.id); continue; }
    const c = o.cache?.get(p.id);
    if (c && c.model === o.model && (!p.sha256 || c.sha256 === p.sha256)) { skipped.cached.push(p.id); continue; }
    todo.push({ id: p.id, subject, bytes: p.bytes });
  }
  return { todo, skipped };
}

/** The part of WorkersAIClefRater extraction needs (so a fake can stand in). */
export interface FeatureSource {
  features(subject: RatingSubject, photos: readonly { id: string; bytes?: Uint8Array }[]): Promise<{ photoId: string; x: Record<string, number>; confidence: number }[]>;
}

/** Run the plan: read each photo, ask Clef, hand each row to `write` as soon as it arrives (resumable). */
export async function runExtraction(plan: ExtractionPlan, o: {
  source: FeatureSource; model: ClefModel; now: () => string;
  read(id: string): Promise<{ bytes: Uint8Array; sha256: string }>;
  write(row: FeatureCacheRow): Promise<void>;
  concurrency?: number; onError?: (id: string, e: unknown) => void;
}): Promise<{ done: number; failed: number }> {
  let next = 0, done = 0, failed = 0;
  const worker = async () => {
    while (next < plan.todo.length) {
      const t = plan.todo[next++]!;
      try {
        if (!canRatePhotos(t.subject)) {
          failed++;
          o.onError?.(t.id, new Error("subject is not eligible for photo rating"));
          continue;
        }
        const img = await o.read(t.id);
        if (!(img.bytes instanceof Uint8Array) || img.bytes.byteLength === 0 || img.bytes.byteLength > MAX_CLEF_PHOTO_BYTES) {
          failed++;
          o.onError?.(t.id, new Error(`photo byte length out of bounds: ${img.bytes?.byteLength}`));
          continue;
        }
        const [r] = await o.source.features(t.subject, [{ id: t.id, bytes: img.bytes }]);
        if (!r || r.photoId !== t.id) { failed++; continue; }
        await o.write({ id: t.id, sha256: img.sha256, model: o.model, x: r.x, confidence: r.confidence, extractedAt: o.now() });
        done++;
      } catch (e) { failed++; o.onError?.(t.id, e); }
    }
  };
  const requested = o.concurrency ?? 4;
  const normalized = Number.isFinite(requested) ? Math.max(1, Math.floor(requested)) : 1;
  const workerCount = Math.min(normalized, Math.max(1, plan.todo.length));
  await Promise.all(Array.from({ length: workerCount }, worker));
  return { done, failed };
}

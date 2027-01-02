import { cloudflareAiToken, devLoopbackUrl } from "@thenetwork/core";
import { ratingMaxBytes, ratingMaxPhotos } from "../../../../core/src/generated/photoPolicy.ts";
import { canRatePhotos, adultsOnly, BODY_TYPES, photoReadinessDiagnostic, type AppearanceRater, type AppearanceScore, type BodyType, type PhotoReadinessDiagnostic, type PhotoRef, type RatingSubject } from "./appearance.ts";
import { DEFAULT_CLEF_WEIGHTS, validateClefWeights, type ClefWeights } from "./clefWeights.ts";

export const CLEF_MODEL_IDS = Object.freeze({ clef: "@cf/cloudflare/clef", "clef-flash": "@cf/cloudflare/clef-flash" } as const);
export type ClefModel = keyof typeof CLEF_MODEL_IDS;
export const CLEF_PRICE_PER_M_INPUT: Readonly<Record<ClefModel, number>> = Object.freeze({ clef: 0.24, "clef-flash": 0.09 });
const WORKERS_AI_BASE = "https://api.cloudflare.com/client/v4";

export type ClefQuestion =
  | { type: "noul"; instructions: string }
  | { type: "choice"; instructions: string; criteria: Record<string, string> }
  | { type: "score"; instructions: string; criteria: string[] };

const LEVELS7 = Object.freeze(["far below typical", "well below typical", "somewhat below typical", "typical", "somewhat above typical", "well above typical", "far above typical"]) as unknown as string[];
const LEVELS5 = Object.freeze(["very low", "low", "medium", "high", "very high"]) as unknown as string[];

export const CLEF_QUESTIONS: Readonly<Record<string, ClefQuestion>> = Object.freeze({
  "gate.one_adult": Object.freeze({ type: "noul" as const, instructions: "Does this photo clearly show exactly one person, who is an adult?" }),
  "gate.face_visible": Object.freeze({ type: "noul" as const, instructions: "Is that person's face clearly visible (not hidden by sunglasses, a mask, a filter or distance)?" }),
  "gate.body_visible": Object.freeze({ type: "noul" as const, instructions: "Is most of that person's body visible (at least from head to hips)?" }),
  "rate.face": Object.freeze({ type: "score" as const, instructions: "How physically attractive is this person's face?", criteria: LEVELS7 }),
  "rate.body": Object.freeze({ type: "score" as const, instructions: "How physically attractive is this person's body and physique?", criteria: LEVELS7 }),
  "rate.overall": Object.freeze({ type: "score" as const, instructions: "Overall, how physically attractive is this person in this photo?", criteria: LEVELS7 }),
  "aux.photo_quality": Object.freeze({ type: "score" as const, instructions: "Technical photo quality (focus, lighting, framing).", criteria: LEVELS5 }),
  "aux.grooming": Object.freeze({ type: "score" as const, instructions: "How well groomed and put-together does the person look?", criteria: LEVELS5 }),
  "aux.fitness": Object.freeze({ type: "score" as const, instructions: "How physically fit does the person look?", criteria: LEVELS5 }),
  "aux.style": Object.freeze({ type: "score" as const, instructions: "How stylish is the person's clothing and presentation?", criteria: LEVELS5 }),
  "aux.expression": Object.freeze({ type: "score" as const, instructions: "How warm and approachable is the person's expression and posture?", criteria: LEVELS5 }),
  "aux.smile": Object.freeze({ type: "noul" as const, instructions: "Is the person smiling?" }),
  "body.type": Object.freeze({
    type: "choice" as const, instructions: "Which body type best describes this person? Answer unclear if the body is not visible.",
    criteria: Object.freeze({
      slim: "slim or slender build", athletic: "athletic or muscular build", average: "average build", curvy: "curvy build",
      plus_size: "larger or plus-size build", unclear: "body not visible enough to say",
    }),
  }),
});
export const CLEF_STATE = "A dating-profile photo, rated for an internal matching signal that is never shown to anyone. Judge only what is visible in the photo.";

export const CLEF_FEATURES: readonly string[] = Object.freeze(clefFeatureNames(CLEF_QUESTIONS));

export interface ClefAnswer {
  type?: string; noul?: number; choice?: string; score?: number;
  probabilities?: Record<string, number> | number[]; confidence?: number;
}
export interface ClefResult { model?: string; answers: Record<string, ClefAnswer>; usage?: { input_tokens?: number; output_tokens?: number } }

const clamp01 = (x: number) => Math.max(0, Math.min(1, Number.isFinite(x) ? x : 0));
const clampZ = (x: number) => Math.max(-3, Math.min(3, Number.isFinite(x) ? x : 0));

export function clefFeatureNames(questions: Record<string, ClefQuestion>): string[] {
  return Object.entries(questions).flatMap(([id, q]) => (q.type === "choice" ? Object.keys(q.criteria).map(k => `${id}=${k}`) : [id]));
}

export function clefFeatureRow(questions: Record<string, ClefQuestion>, answers: Record<string, ClefAnswer>, confidenceOf: (id: string) => boolean = () => true): { x: Record<string, number>; confidence: number } {
  const x: Record<string, number> = {};
  const confs: number[] = [];
  for (const [id, q] of Object.entries(questions)) {
    const a = answers && Object.hasOwn(answers, id) ? answers[id] : undefined;
    if (confidenceOf(id) && Number.isFinite(Number(a?.confidence))) confs.push(clamp01(Number(a!.confidence)));
    if (q.type === "noul") { x[id] = clamp01(Number(a?.noul ?? 0.5)); continue; }
    if (q.type === "score") {
      let s = Number(a?.score);
      if (!Number.isFinite(s) && Array.isArray(a?.probabilities)) {
        const cleanProbs = a!.probabilities.map(p => (Number.isFinite(Number(p)) && Number(p) > 0 ? Number(p) : 0));
        const pSum = cleanProbs.reduce((t, p) => t + p, 0);
        if (pSum > 0) s = cleanProbs.reduce((t, p, i) => t + (p / pSum) * i, 0);
      }
      const denom = q.criteria.length - 1;
      x[id] = Number.isFinite(s) && denom > 0 ? clamp01(s / denom) : 0.5;
      continue;
    }
    const keys = Object.keys(q.criteria);
    const pr = a?.probabilities;
    const probs = keys.map((k, i) => {
      const raw = Array.isArray(pr)
        ? pr[i]
        : pr && Object.hasOwn(pr, k)
          ? pr[k]
          : (a?.choice === k ? 1 : 0);
      const num = Number(raw);
      return Number.isFinite(num) && num > 0 ? num : 0;
    });
    const z = probs.reduce((t, p) => t + p, 0) || 1;
    keys.forEach((k, i) => { x[`${id}=${k}`] = clamp01(probs[i]! / z); });
  }
  return { x, confidence: confs.length ? confs.reduce((s, c) => s + c, 0) / confs.length : 0.7 };
}

export function clefFeatures(answers: Record<string, ClefAnswer>): { x: Record<string, number>; confidence: number } {
  return clefFeatureRow(CLEF_QUESTIONS, answers, id => id.startsWith("rate."));
}

export function applyHead(w: ClefWeights, x: Record<string, number>): { face: number; body: number; overall: number } {
  const dim = (d: "face" | "body" | "overall") => {
    const h = w.heads[d], c = w.calibration[d];
    let s = h.b;
    for (const [f, k] of Object.entries(h.w)) {
      const val = x && Object.hasOwn(x, f) ? x[f] : 0;
      s += k * (typeof val === "number" && Number.isFinite(val) ? val : 0);
    }
    return clampZ((s - c.mean) / (c.sd || 1));
  };
  return { face: dim("face"), body: dim("body"), overall: dim("overall") };
}

const IMAGE_MIME_RE = /^image\/[a-z0-9.+-]+$/i;
const HEADER_CONTROL_RE = /[\r\n\0]/;

function assertClefOptions(o: ClefCallOptions): { token: string; accountId: string; model: ClefModel } {
  const token = typeof o.token === "string" ? o.token.trim() : "";
  const accountId = typeof o.accountId === "string" ? o.accountId.trim() : "";
  if (!token || !accountId) throw new ClefError("Clef needs CLOUDFLARE_AI_TOKEN and CLOUDFLARE_ACCOUNT_ID");
  if (HEADER_CONTROL_RE.test(token)) throw new ClefError("Clef token must not contain control characters");
  const model = (o.model ?? "clef") as ClefModel;
  if (typeof model !== "string" || !Object.hasOwn(CLEF_MODEL_IDS, model)) {
    throw new ClefError(`Unknown Clef model: ${String(model)}`);
  }
  return { token, accountId, model };
}

export type ClefFetch = (url: string, init: { method: string; headers: Record<string, string>; body: string; redirect?: RequestRedirect; signal?: AbortSignal }) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

export interface ClefCallOptions {
  token: string;
  accountId: string;
  model?: ClefModel;
  fetch?: ClefFetch;
  baseUrl?: string;
}

export interface ClefRequest { state: string; questions: Record<string, ClefQuestion>; images?: string[] }

export async function clefRun(o: ClefCallOptions, req: ClefRequest, signal?: AbortSignal): Promise<ClefResult> {
  const { token, accountId, model } = assertClefOptions(o);
  const url = `${o.baseUrl ?? WORKERS_AI_BASE}/accounts/${encodeURIComponent(accountId)}/ai/run/${CLEF_MODEL_IDS[model]}`;
  const body = { model, state: req.state, questions: req.questions, ...(req.images?.length ? { images: req.images } : {}) };
  const f = o.fetch ?? (globalThis.fetch as unknown as ClefFetch);
  const res = await f(url, { method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body: JSON.stringify(body), redirect: "error", ...(signal ? { signal } : {}) });
  const j = (await res.json().catch(() => ({}))) as { success?: boolean; result?: ClefResult; errors?: { message?: string }[] };
  if (!res.ok || j.success === false || !j.result?.answers) throw new ClefError(`Workers AI ${res.status}: ${j.errors?.map(e => e.message).join("; ") || "no answers"}`, res.status);
  return j.result;
}

export interface ClefRaterOptions extends ClefCallOptions {
  model?: ClefModel;
  weights?: ClefWeights;
  loadPhoto?: (p: PhotoRef) => Promise<{ bytes: Uint8Array; contentType?: string } | null>;
  maxPhotos?: number;
  timeoutMs?: number;
  retries?: number;
  retryDelayMs?: number;
}

export class ClefError extends Error { constructor(msg: string, readonly status?: number) { super(msg); } }

const CLEF_PHOTO_TIMEOUT_MS = 12_000;
const CLEF_PHOTO_MAX_RETRIES = 0;
const CLEF_PHOTO_RETRY_DELAY_MS = 150;
const CLEF_PHOTO_CONCURRENCY = 4;

function isRetryableClefError(err: unknown): boolean {
  if (err instanceof ClefError) {
    return err.status !== undefined && (err.status === 408 || err.status === 429 || err.status >= 500);
  }
  return true;
}

const delay = (ms: number) => ms > 0 ? new Promise<void>(resolve => { setTimeout(resolve, ms); }) : Promise.resolve();

const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64");
function sniffType(bytes: Uint8Array): string {
  if (bytes[0] === 0x89 && bytes[1] === 0x50) return "image/png";
  if (bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[8] === 0x57) return "image/webp";
  return "image/jpeg";
}

export class WorkersAIClefRater implements AppearanceRater {
  readonly id: string;
  private readonly w: ClefWeights;
  constructor(private o: ClefRaterOptions) {
    const { model } = assertClefOptions(o);
    this.w = validateClefWeights(o.weights ?? DEFAULT_CLEF_WEIGHTS);
    this.id = `clef-${model}-${this.w.version}`;
  }

  static fromEnv(env: Record<string, string | undefined> = process.env, o: Partial<ClefRaterOptions> = {}): WorkersAIClefRater {
    const model = (env.CLEF_MODEL === "clef-flash" ? "clef-flash" : "clef") as ClefModel;
    const baseUrl = o.baseUrl ?? devLoopbackUrl(env.CLOUDFLARE_AI_BASE_URL, env);
    return new WorkersAIClefRater({ token: cloudflareAiToken(env) ?? "", accountId: env.CLOUDFLARE_ACCOUNT_ID?.trim() ?? "", model, ...(baseUrl ? { baseUrl } : {}), ...o });
  }

  async ask(image: { bytes: Uint8Array; contentType?: string }, signal?: AbortSignal): Promise<ClefResult> {
    if (!(image.bytes instanceof Uint8Array) || image.bytes.byteLength === 0) throw new ClefError("photo bytes must be non-empty");
    if (image.bytes.byteLength > ratingMaxBytes) throw new ClefError("photo over Clef's 4 MiB limit: resize before rating");
    const contentType = image.contentType ?? sniffType(image.bytes);
    if (typeof contentType !== "string" || !IMAGE_MIME_RE.test(contentType)) throw new ClefError(`Invalid image contentType: ${String(contentType)}`);
    const timeoutMs = this.o.timeoutMs ?? CLEF_PHOTO_TIMEOUT_MS;
    const effectiveSignal = signal ?? (timeoutMs > 0 ? AbortSignal.timeout(timeoutMs) : undefined);
    return clefRun(
      { ...this.o, model: this.o.model ?? "clef" },
      { state: CLEF_STATE, questions: CLEF_QUESTIONS, images: [`data:${contentType};base64,${b64(image.bytes)}`] },
      effectiveSignal,
    );
  }

  private async askWithRetry(image: { bytes: Uint8Array; contentType?: string }): Promise<ClefResult> {
    const maxRetries = Math.max(0, this.o.retries ?? CLEF_PHOTO_MAX_RETRIES);
    const baseDelay = this.o.retryDelayMs ?? CLEF_PHOTO_RETRY_DELAY_MS;
    let lastError: unknown;
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      try {
        return await this.ask(image);
      } catch (err) {
        lastError = err;
        if (attempt >= maxRetries || !isRetryableClefError(err)) throw err;
        await delay(baseDelay * (attempt + 1));
      }
    }
    throw lastError;
  }

  async features(subject: RatingSubject, photos: readonly PhotoRef[]): Promise<{ photoId: string; x: Record<string, number>; confidence: number }[]> {
    if (!canRatePhotos(subject)) return [];
    const rawMaxPhotos = this.o.maxPhotos ?? ratingMaxPhotos;
    const maxPhotos = Number.isFinite(rawMaxPhotos) ? Math.max(0, Math.min(ratingMaxPhotos, Math.floor(rawMaxPhotos))) : ratingMaxPhotos;
    const selected = photos.slice(0, maxPhotos);
    if (selected.length === 0) return [];
    const results: ({ photoId: string; x: Record<string, number>; confidence: number } | null)[] = new Array(selected.length).fill(null);
    let cursor = 0;
    const worker = async () => {
      while (cursor < selected.length) {
        const idx = cursor++;
        const p = selected[idx]!;
        const img = p.bytes ? { bytes: p.bytes } : (await this.o.loadPhoto?.(p)) ?? null;
        if (!img) continue;
        const r = await this.askWithRetry(img);
        results[idx] = { photoId: p.id, ...clefFeatures(r.answers) };
      }
    };
    const concurrency = Math.min(CLEF_PHOTO_CONCURRENCY, selected.length);
    await Promise.all(Array.from({ length: concurrency }, worker));
    return results.filter((r): r is NonNullable<typeof r> => r !== null);
  }

  async rateWithReadiness(subject: RatingSubject, photos: readonly PhotoRef[]): Promise<{
    score: AppearanceScore | null;
    readiness: PhotoReadinessDiagnostic | null;
  }> {
    if (!canRatePhotos(subject)) return { score: null, readiness: null };
    if (!photos.length) {
      return {
        score: null,
        readiness: photoReadinessDiagnostic(subject, [], { oneAdultGate: this.w.gate.oneAdult }),
      };
    }
    const allRows = await this.features(subject, photos);
    const readiness = photoReadinessDiagnostic(subject, allRows, { oneAdultGate: this.w.gate.oneAdult });
    const rows = allRows.filter(r => (r.x["gate.one_adult"] ?? 0) >= this.w.gate.oneAdult);
    if (!rows.length) return { score: null, readiness };
    const per = rows.map(r => ({ z: applyHead(this.w, r.x), g: r.x["gate.one_adult"]!, faceVis: r.x["gate.face_visible"] ?? 0.5, c: r.confidence }));
    const wsum = per.reduce((s, p) => s + p.g, 0);
    if (!Number.isFinite(wsum) || wsum <= 0) return null;
    const mean = (k: "face" | "body" | "overall") => per.reduce((s, p) => s + p.g * p.z[k], 0) / wsum;
    const m = { face: mean("face"), body: mean("body"), overall: mean("overall") };
    const spread = per.length > 1 ? Math.sqrt(per.reduce((s, p) => s + (p.z.overall - m.overall) ** 2, 0) / (per.length - 1)) : this.w.confidence.singlePhotoSpread;
    const clefConf = per.reduce((s, p) => s + p.c, 0) / per.length, faceVis = per.reduce((s, p) => s + p.faceVis, 0) / per.length;
    const confidence = clamp01(this.w.confidence.scale * (1 - 1 / (1 + per.length)) * (1 / (1 + spread)) * (0.5 + 0.5 * clefConf) * (0.5 + 0.5 * faceVis) * 2);
    let bodyType: BodyType | undefined, bodyTypeConfidence: number | undefined;
    const vis = rows.filter(r => (r.x["gate.body_visible"] ?? 0) >= 0.5);
    if (vis.length) {
      const pr = BODY_TYPES.map(t => vis.reduce((s, r) => s + (r.x[`body.type=${t}`] ?? 0), 0) / vis.length);
      const unclear = vis.reduce((s, r) => s + (r.x["body.type=unclear"] ?? 0), 0) / vis.length;
      const i = pr.reduce((bi, p, k) => (p > pr[bi]! ? k : bi), 0);
      if (pr[i]! >= this.w.bodyType.minProb && unclear < 0.5) { bodyType = BODY_TYPES[i]; bodyTypeConfidence = clamp01(pr[i]! * (1 - unclear)); }
    }
    return {
      score: {
        face: m.face, body: m.body, overall: m.overall, confidence, photos: per.length, ...(per.length > 1 ? { spread } : {}),
        model: this.id, ...(bodyType ? { bodyType, bodyTypeConfidence } : {}),
      },
      readiness,
    };
  }

  async rate(subject: RatingSubject, photos: readonly PhotoRef[]): Promise<AppearanceScore | null> {
    return (await this.rateWithReadiness(subject, photos)).score;
  }
}

export function makeClefRater(o: ClefRaterOptions): AppearanceRater {
  return adultsOnly(new WorkersAIClefRater(o));
}
export function makeClefRaterFromEnv(env: Record<string, string | undefined> = process.env, o: Partial<ClefRaterOptions> = {}): AppearanceRater {
  return adultsOnly(WorkersAIClefRater.fromEnv(env, o));
}

// Appearance-free match receipt for a non-private run.
//
// The public replay bytes contain only pseudonymous match facts and the
// non-private run header. Appearance, body type, Date-lane standing and any
// hash of those fields are rejected by a strict allowlist before a receipt is
// built. The verifier recomputes every digest; one flipped field fails.
// No chain, no token: plain canonical JSON plus SHA-256, in the HoloIO receipt
// shape (model hash, input hash, output hash, body hash) with a self-run caveat.

import { createHash } from "node:crypto";

export const MATCH_RECEIPT_SCHEMA = "thenetwork/match-receipt/1" as const;
export const MATCH_RECEIPT_CAVEAT = "self-run non-private run; not production; no chain; no token" as const;
export const MATCH_RECEIPT_MODEL = "appearance-free-match-receipt-v1" as const;

export interface PublicMatch {
  match_id: string;
  lane: "friend" | "intro" | "date" | "work";
  member_a: string;
  member_b: string;
  outcome: "pending" | "scheduled" | "completed" | "no_show" | "declined";
}

export interface NonPrivateRunInput {
  run_id: string;
  seed: number;
  days: number;
  app: string;
  matches: PublicMatch[];
}

export interface MatchReplayBody {
  run_id: string;
  seed: number;
  days: number;
  app: string;
  matches: PublicMatch[];
}

export interface AppearanceFreeMatchReceipt {
  schema: typeof MATCH_RECEIPT_SCHEMA;
  kind: "match-receipt";
  scope: "non-private-run";
  model: typeof MATCH_RECEIPT_MODEL;
  model_hash: string;
  input_hash: string;
  output_hash: string;
  body_hash: string;
  caveat: typeof MATCH_RECEIPT_CAVEAT;
  body: MatchReplayBody;
}

export class ReceiptPrivacyError extends Error {
  readonly field: string;
  constructor(field: string) {
    super(`forbidden non-public field in match replay: ${field}`);
    this.name = "ReceiptPrivacyError";
    this.field = field;
  }
}

const BODY_KEYS = new Set(["run_id", "seed", "days", "app", "matches"]);
const MATCH_KEYS = new Set(["match_id", "lane", "member_a", "member_b", "outcome"]);
const RECEIPT_KEYS = new Set(["schema", "kind", "scope", "model", "model_hash", "input_hash", "output_hash", "body_hash", "caveat", "body"]);
const LANES = new Set(["friend", "intro", "date", "work"]);
const OUTCOMES = new Set(["pending", "scheduled", "completed", "no_show", "declined"]);
// Privacy-sensitive names that must never appear as keys, in any nesting, in the public bytes.
const FORBIDDEN_TERMS = [
  "appearance", "body_type", "bodytype", "body type", "date_lane", "datelane", "date-lane", "date lane",
  "datelane_standing", "date_lane_standing", "date-lane standing", "looks", "looks_rating", "attractiveness",
  "face_score", "body_score", "overall_score", "photo", "photos", "hidden", "private_standing",
];

function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/** Deterministic canonical JSON: sorted object keys, no whitespace, UTF-8. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{${keys.map(k => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(",")}}`;
}

function assertNoForbiddenTerms(value: unknown, path: string): void {
  if (typeof value === "string") {
    const low = value.toLowerCase();
    if (FORBIDDEN_TERMS.some(term => low.includes(term))) throw new ReceiptPrivacyError(path);
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((item, i) => assertNoForbiddenTerms(item, `${path}[${i}]`));
    return;
  }
  if (value && typeof value === "object") {
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      const lowKey = key.toLowerCase();
      if (FORBIDDEN_TERMS.some(term => lowKey.includes(term))) throw new ReceiptPrivacyError(`${path}.${key}`);
      // No public body or match field may carry a hash, especially a hash of a hidden rating.
      if (lowKey.endsWith("_hash") || lowKey.endsWith("hash") || /^[0-9a-f]{32,128}$/i.test(String(item ?? ""))) {
        throw new ReceiptPrivacyError(`${path}.${key}`);
      }
      assertNoForbiddenTerms(item, `${path}.${key}`);
    }
  }
}

function assertStrictKeys(obj: unknown, allowed: Set<string>, where: string): Record<string, unknown> {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) throw new ReceiptPrivacyError(`${where}: expected object`);
  const record = obj as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (!allowed.has(key)) throw new ReceiptPrivacyError(`${where}.${key}`);
  }
  return record;
}

function validateAndNormalizeMatch(raw: unknown, index: number): PublicMatch {
  const m = assertStrictKeys(raw, MATCH_KEYS, `matches[${index}]`);
  const match_id = String(m.match_id ?? "");
  const lane = String(m.lane ?? "");
  const member_a = String(m.member_a ?? "");
  const member_b = String(m.member_b ?? "");
  const outcome = String(m.outcome ?? "");
  if (!/^[a-z0-9][a-z0-9_-]{2,63}$/.test(match_id)) throw new ReceiptPrivacyError(`matches[${index}].match_id`);
  if (!LANES.has(lane)) throw new ReceiptPrivacyError(`matches[${index}].lane`);
  if (!/^p\d{2,8}$/.test(member_a) || !/^p\d{2,8}$/.test(member_b) || member_a === member_b) {
    throw new ReceiptPrivacyError(`matches[${index}].members`);
  }
  if (!OUTCOMES.has(outcome)) throw new ReceiptPrivacyError(`matches[${index}].outcome`);
  return { match_id, lane: lane as PublicMatch["lane"], member_a, member_b, outcome: outcome as PublicMatch["outcome"] };
}

function normalizeBody(input: NonPrivateRunInput): MatchReplayBody {
  assertNoForbiddenTerms(input, "body");
  const body = assertStrictKeys(input, BODY_KEYS, "body");
  const run_id = String(body.run_id ?? "");
  const seed = Number(body.seed);
  const days = Number(body.days);
  const app = String(body.app ?? "");
  if (!/^[a-z0-9][a-z0-9_.-]{2,63}$/i.test(run_id)) throw new ReceiptPrivacyError("body.run_id");
  if (!Number.isInteger(seed) || !Number.isFinite(seed)) throw new ReceiptPrivacyError("body.seed");
  if (!Number.isInteger(days) || days <= 0 || days > 3650) throw new ReceiptPrivacyError("body.days");
  if (!/^[a-z0-9][a-z0-9_.-]{1,63}$/i.test(app)) throw new ReceiptPrivacyError("body.app");
  if (!Array.isArray(body.matches)) throw new ReceiptPrivacyError("body.matches");
  const matches = body.matches.map((m, i) => validateAndNormalizeMatch(m, i));
  matches.sort((a, b) => a.match_id.localeCompare(b.match_id));
  return { run_id, seed, days, app, matches };
}

function digests(body: MatchReplayBody) {
  const inputBytes = canonicalJson({ run_id: body.run_id, seed: body.seed, days: body.days, app: body.app });
  const outputBytes = canonicalJson(body.matches);
  const bodyBytes = canonicalJson(body);
  return {
    modelHash: sha256Hex(MATCH_RECEIPT_MODEL),
    inputHash: sha256Hex(inputBytes),
    outputHash: sha256Hex(outputBytes),
    bodyHash: sha256Hex(bodyBytes),
  };
}

/** Build a deterministic appearance-free receipt. Rejects any private field or hash. */
export function buildAppearanceFreeMatchReceipt(input: NonPrivateRunInput): AppearanceFreeMatchReceipt {
  const body = normalizeBody(input);
  const d = digests(body);
  return {
    schema: MATCH_RECEIPT_SCHEMA,
    kind: "match-receipt",
    scope: "non-private-run",
    model: MATCH_RECEIPT_MODEL,
    model_hash: d.modelHash,
    input_hash: d.inputHash,
    output_hash: d.outputHash,
    body_hash: d.bodyHash,
    caveat: MATCH_RECEIPT_CAVEAT,
    body,
  };
}

export interface ReceiptVerification {
  ok: boolean;
  errors: string[];
  computed?: { model_hash: string; input_hash: string; output_hash: string; body_hash: string };
}

/** Recompute every digest and strict field check from the receipt's public bytes. */
export function verifyAppearanceFreeMatchReceipt(receipt: unknown): ReceiptVerification {
  const errors: string[] = [];
  let body: MatchReplayBody;
  let computed: { model_hash: string; input_hash: string; output_hash: string; body_hash: string } | undefined;
  try {
    const r = assertStrictKeys(receipt, RECEIPT_KEYS, "receipt");
    if (r.schema !== MATCH_RECEIPT_SCHEMA) errors.push("schema");
    if (r.kind !== "match-receipt") errors.push("kind");
    if (r.scope !== "non-private-run") errors.push("scope");
    if (r.model !== MATCH_RECEIPT_MODEL) errors.push("model");
    if (r.caveat !== MATCH_RECEIPT_CAVEAT) errors.push("caveat");
    body = normalizeBody(r.body as NonPrivateRunInput);
    const d = digests(body);
    computed = { model_hash: d.modelHash, input_hash: d.inputHash, output_hash: d.outputHash, body_hash: d.bodyHash };
    for (const key of ["model_hash", "input_hash", "output_hash", "body_hash"] as const) {
      const want = (r as Record<string, unknown>)[key];
      if (typeof want !== "string" || !/^[0-9a-f]{64}$/.test(want) || want !== computed[key]) errors.push(key);
    }
  } catch (err) {
    errors.push(err instanceof Error ? err.message : String(err));
  }
  return { ok: errors.length === 0, errors, computed };
}

/** Human-readable miss list when verification fails (empty when valid). */
export function receiptMissList(receipt: unknown): string[] {
  return verifyAppearanceFreeMatchReceipt(receipt).errors;
}

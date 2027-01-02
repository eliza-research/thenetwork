import { createHash } from "node:crypto";

export const MATCH_RECEIPT_SCHEMA = "thenetwork/match-receipt/1" as const;
export const MATCH_RECEIPT_CAVEAT = "self-run non-private run; not production; no chain; no token" as const;
export const MATCH_RECEIPT_MODEL = "appearance-free-match-receipt-v1" as const;
export const MAX_MATCH_RECEIPT_SEED = 0xffffffff;
export const MAX_MATCH_RECEIPT_MATCHES = 10_000;

function compareCodeUnits(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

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
const FORBIDDEN_TOKENS = new Set([
  "appearance",
  "appearances",
  "attract",
  "attraction",
  "attractions",
  "attractive",
  "attractiveness",
  "bodytype",
  "datelane",
  "looks",
  "photos",
  "standing",
  "standings",
]);
const FORBIDDEN_PAIRS = [
  ["body", "type"],
  ["date", "lane"],
  ["face", "score"],
  ["body", "score"],
  ["overall", "score"],
];

function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) {
    const parts: string[] = [];
    for (let i = 0; i < value.length; i++) {
      const item = value[i];
      if (item === undefined || typeof item === "function" || typeof item === "symbol") {
        parts.push("null");
      } else {
        parts.push(canonicalJson(item));
      }
    }
    return `[${parts.join(",")}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  const parts: string[] = [];
  for (const key of keys) {
    const item = obj[key];
    if (item === undefined || typeof item === "function" || typeof item === "symbol") continue;
    parts.push(`${JSON.stringify(key)}:${canonicalJson(item)}`);
  }
  return `{${parts.join(",")}}`;
}

function tokensOf(value: string): string[] {
  return value
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

function isForbiddenToken(token: string): boolean {
  if (FORBIDDEN_TOKENS.has(token)) return true;
  return token.endsWith("s") && FORBIDDEN_TOKENS.has(token.slice(0, -1));
}

function hasForbiddenText(value: string): boolean {
  const tokens = tokensOf(value);
  for (const token of tokens) if (isForbiddenToken(token)) return true;
  for (let i = 0; i + 1 < tokens.length; i++) {
    for (const [a, b] of FORBIDDEN_PAIRS) {
      if (tokens[i] === a && tokens[i + 1] === b) return true;
    }
  }
  return false;
}

function isBenignSplitIdentifier(tokens: string[], compact: string): boolean {
  if (/^[A-Za-z]+(?:19|20)\d{2}$/.test(compact)) return true;
  if (/^[A-Za-z]+(?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])[A-Za-z]?$/.test(compact)) return true;
  const alpha = tokens.filter(token => /^[A-Za-z]+$/.test(token));
  const numeric = tokens.filter(token => /^\d+$/.test(token));
  const mixed = tokens.filter(token => /[A-Za-z]/.test(token) && /[0-9]/.test(token));
  const benignNumbers =
    numeric.length === 0 ||
    (numeric.length === 1 && numeric[0]!.length <= 4) ||
    (numeric.some(token => /^(?:19|20)\d{2}$/.test(token)) &&
      numeric.every(token => token.length <= 2 || /^(?:19|20)\d{2}$/.test(token)));
  if (!benignNumbers) return false;
  if (mixed.length === 0 && alpha.length + numeric.length === tokens.length) return true;
  return mixed.length === 1 && mixed[0]!.length <= 3 && alpha.some(token => token.length >= 3);
}

function looksEncodedDigest(value: string): boolean {
  if (/[0-9a-f]{12,}/i.test(value)) return true;
  const compact = value.replace(/[._-]/g, "");
  if (/[0-9a-f]{12,}/i.test(compact)) return true;
  const tokens = value.match(/[A-Za-z0-9]+/g) ?? [];
  for (const token of tokens) {
    if (token.length < 8) continue;
    if (/^[A-Za-z]+(?:19|20)\d{2}$/.test(token)) continue;
    if (/^(?:[A-Z][a-z]+)+$/.test(token)) continue;
    if (token.length >= 32) return true;
    const hasLower = /[a-z]/.test(token);
    const hasUpper = /[A-Z]/.test(token);
    const hasDigit = /[0-9]/.test(token);
    if (hasDigit && (hasLower || hasUpper)) return true;
    if (hasUpper && hasLower && token.length >= 12) return true;
    if (hasUpper && hasDigit) return true;
  }
  if (tokens.length > 1 && compact.length >= 8 && !isBenignSplitIdentifier(tokens, compact)) {
    if (compact.length >= 32) return true;
    const hasLower = /[a-z]/.test(compact);
    const hasUpper = /[A-Z]/.test(compact);
    const hasDigit = /[0-9]/.test(compact);
    if (hasDigit && (hasLower || hasUpper)) return true;
    if (hasUpper && hasLower && compact.length >= 12) return true;
    if (hasUpper && hasDigit) return true;
  }
  return false;
}

function isMemberId(value: unknown): value is string {
  return typeof value === "string" && /^p\d{2,8}$/.test(value);
}

function assertNoForbiddenTerms(value: unknown, path: string): void {
  if (typeof value === "string") {
    if (hasForbiddenText(value) || looksEncodedDigest(value)) throw new ReceiptPrivacyError(path);
    return;
  }
  if (Array.isArray(value)) {
    if (Object.getPrototypeOf(value) !== Array.prototype) throw new ReceiptPrivacyError(`${path}: prototype`);
    if (Object.getOwnPropertySymbols(value).length > 0) throw new ReceiptPrivacyError(`${path}: symbol`);
    for (let i = 0; i < value.length; i++) {
      const desc = Object.getOwnPropertyDescriptor(value, String(i));
      if (!desc || !("value" in desc) || !desc.enumerable || desc.value === undefined) {
        throw new ReceiptPrivacyError(`${path}[${i}]`);
      }
      assertNoForbiddenTerms(desc.value, `${path}[${i}]`);
    }
    for (const key of Object.getOwnPropertyNames(value)) {
      if (key === "length") continue;
      const index = Number(key);
      if (!Number.isInteger(index) || index < 0 || index >= value.length || String(index) !== key) {
        throw new ReceiptPrivacyError(`${path}.${key}`);
      }
    }
    return;
  }
  if (value && typeof value === "object") {
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) throw new ReceiptPrivacyError(`${path}: prototype`);
    if (Object.getOwnPropertySymbols(value).length > 0) throw new ReceiptPrivacyError(`${path}: symbol`);
    const record = value as Record<string, unknown>;
    for (const key of Object.getOwnPropertyNames(record)) {
      const desc = Object.getOwnPropertyDescriptor(record, key);
      if (!desc || !("value" in desc) || !desc.enumerable) throw new ReceiptPrivacyError(`${path}.${key}`);
      if (hasForbiddenText(key)) throw new ReceiptPrivacyError(`${path}.${key}`);
      const lowKey = key.toLowerCase();
      if (lowKey.endsWith("_hash") || lowKey.endsWith("hash")) {
        throw new ReceiptPrivacyError(`${path}.${key}`);
      }
      if (desc.value === undefined) throw new ReceiptPrivacyError(`${path}.${key}`);
      // Long pseudonyms resemble encoded tokens. Only the two member fields allow them.
      if ((key === "member_a" || key === "member_b") && isMemberId(desc.value)) continue;
      assertNoForbiddenTerms(desc.value, `${path}.${key}`);
    }
  }
}

function assertStrictKeys(obj: unknown, allowed: Set<string>, where: string): Record<string, unknown> {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) throw new ReceiptPrivacyError(`${where}: expected object`);
  const proto = Object.getPrototypeOf(obj);
  if (proto !== Object.prototype && proto !== null) throw new ReceiptPrivacyError(`${where}: prototype`);
  if (Object.getOwnPropertySymbols(obj).length > 0) throw new ReceiptPrivacyError(`${where}: symbol`);
  const record = obj as Record<string, unknown>;
  for (const key of Object.getOwnPropertyNames(record)) {
    const desc = Object.getOwnPropertyDescriptor(record, key);
    if (!desc || !("value" in desc) || !desc.enumerable) throw new ReceiptPrivacyError(`${where}.${key}`);
    if (!allowed.has(key)) throw new ReceiptPrivacyError(`${where}.${key}`);
    if (desc.value === undefined) throw new ReceiptPrivacyError(`${where}.${key}`);
  }
  for (const key of allowed) {
    if (!Object.prototype.hasOwnProperty.call(record, key)) throw new ReceiptPrivacyError(`${where}.${key}`);
  }
  return record;
}

function validateAndNormalizeMatch(raw: unknown, index: number): PublicMatch {
  const m = assertStrictKeys(raw, MATCH_KEYS, `matches[${index}]`);
  if (typeof m.match_id !== "string" || !/^[a-z0-9][a-z0-9_-]{2,63}$/.test(m.match_id)) {
    throw new ReceiptPrivacyError(`matches[${index}].match_id`);
  }
  if (typeof m.lane !== "string" || !LANES.has(m.lane)) throw new ReceiptPrivacyError(`matches[${index}].lane`);
  if (!isMemberId(m.member_a) || !isMemberId(m.member_b) || m.member_a === m.member_b) {
    throw new ReceiptPrivacyError(`matches[${index}].members`);
  }
  if (typeof m.outcome !== "string" || !OUTCOMES.has(m.outcome)) {
    throw new ReceiptPrivacyError(`matches[${index}].outcome`);
  }
  return {
    match_id: m.match_id,
    lane: m.lane as PublicMatch["lane"],
    member_a: m.member_a,
    member_b: m.member_b,
    outcome: m.outcome as PublicMatch["outcome"],
  };
}

function normalizeBody(input: unknown): MatchReplayBody {
  assertNoForbiddenTerms(input, "body");
  const body = assertStrictKeys(input, BODY_KEYS, "body");
  if (typeof body.run_id !== "string" || !/^[a-z0-9][a-z0-9_.-]{2,63}$/i.test(body.run_id)) {
    throw new ReceiptPrivacyError("body.run_id");
  }
  if (
    typeof body.seed !== "number" ||
    !Number.isFinite(body.seed) ||
    !Number.isInteger(body.seed) ||
    Object.is(body.seed, -0) ||
    body.seed < 0 ||
    body.seed > MAX_MATCH_RECEIPT_SEED
  ) {
    throw new ReceiptPrivacyError("body.seed");
  }
  if (
    typeof body.days !== "number" ||
    !Number.isFinite(body.days) ||
    !Number.isInteger(body.days) ||
    body.days <= 0 ||
    body.days > 3650
  ) {
    throw new ReceiptPrivacyError("body.days");
  }
  if (typeof body.app !== "string" || !/^[a-z0-9][a-z0-9_.-]{1,63}$/i.test(body.app)) {
    throw new ReceiptPrivacyError("body.app");
  }
  if (!Array.isArray(body.matches) || body.matches.length > MAX_MATCH_RECEIPT_MATCHES) {
    throw new ReceiptPrivacyError("body.matches");
  }
  const matches = body.matches.map((m, i) => validateAndNormalizeMatch(m, i));
  const sorted = [...matches].sort((a, b) => compareCodeUnits(a.match_id, b.match_id));
  for (let i = 1; i < sorted.length; i++) {
    if (sorted[i - 1]!.match_id === sorted[i]!.match_id) throw new ReceiptPrivacyError("body.matches.match_id");
  }
  return { run_id: body.run_id, seed: body.seed, days: body.days, app: body.app, matches: sorted };
}

function parseReceivedBody(input: unknown): MatchReplayBody {
  const body = normalizeBody(input);
  const receivedMatches = (input as { matches: PublicMatch[] }).matches;
  for (let i = 0; i < receivedMatches.length; i++) {
    if (receivedMatches[i]!.match_id !== body.matches[i]!.match_id) {
      throw new ReceiptPrivacyError("body.matches");
    }
  }
  return body;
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

export function verifyAppearanceFreeMatchReceipt(receipt: unknown): ReceiptVerification {
  const errors: string[] = [];
  let computed: { model_hash: string; input_hash: string; output_hash: string; body_hash: string } | undefined;
  try {
    const r = assertStrictKeys(receipt, RECEIPT_KEYS, "receipt");
    if (r.schema !== MATCH_RECEIPT_SCHEMA) errors.push("schema");
    if (r.kind !== "match-receipt") errors.push("kind");
    if (r.scope !== "non-private-run") errors.push("scope");
    if (r.model !== MATCH_RECEIPT_MODEL) errors.push("model");
    if (r.caveat !== MATCH_RECEIPT_CAVEAT) errors.push("caveat");
    const body = parseReceivedBody(r.body);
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

export function receiptMissList(receipt: unknown): string[] {
  return verifyAppearanceFreeMatchReceipt(receipt).errors;
}

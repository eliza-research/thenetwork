import { parseCloudJson } from "@thenetwork/core/svc/cloud";
import { createHash } from "node:crypto";
import { readCapped } from "@thenetwork/core/body";
import { svcVerify } from "@thenetwork/core/svc/svc-auth";
import { PROFILE_REVIEW_WITHDRAWAL_PATH, parseProfileReviewWithdrawalRequest, parseProfileReviewWithdrawalProof,
  type ProfileReviewWithdrawalRequest, type ProfileReviewWithdrawalProof } from "@thenetwork/core/svc/profile-review-withdrawal";
import type { SuggestionOwner } from "./profile-suggestions.ts";

export type SuggestionWithdrawalOwnerResolver = (request: ProfileReviewWithdrawalRequest, requestSha256: string) => Promise<ProfileReviewWithdrawalProof | null>;
export interface ConnectionCleanupCounts { pending: number; retainedAccepted: number; linkedFacts: number }
export interface ProfileSuggestionWithdrawalDeps {
  secret: string; now: () => number; valid: () => boolean;
  resolveWithdrawalOwner: (request: ProfileReviewWithdrawalRequest, requestSha256: string) => Promise<unknown | null>;
  applyOwnerWithdrawal: (owner: SuggestionOwner, request: ProfileReviewWithdrawalRequest,
    proof: ProfileReviewWithdrawalProof, fence: () => boolean) => Promise<ConnectionCleanupCounts | null>;
}
const MAX_EPOCH_MS = 8_640_000_000_000_000;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const validSecret = (value: unknown): value is string =>
  typeof value === "string" && value.trim().length >= 32 && !CONTROL_CHAR_RE.test(value);
const validEpochMs = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0 && value <= MAX_EPOCH_MS;
const readValidCount = (counts: Record<string, unknown>, key: keyof ConnectionCleanupCounts): number | null => {
  const desc = Object.getOwnPropertyDescriptor(counts, key);
  if (!desc || !("value" in desc)) return null;
  return typeof desc.value === "number" && Number.isSafeInteger(desc.value) && desc.value >= 0 ? desc.value : null;
};
const readCleanupCounts = (counts: unknown): ConnectionCleanupCounts | null => {
  if (typeof counts !== "object" || counts === null || Array.isArray(counts)) return null;
  const proto = Object.getPrototypeOf(counts);
  if (proto !== Object.prototype && proto !== null) return null;
  const record = counts as Record<string, unknown>;
  const pending = readValidCount(record, "pending");
  const retainedAccepted = readValidCount(record, "retainedAccepted");
  const linkedFacts = readValidCount(record, "linkedFacts");
  if (pending === null || retainedAccepted === null || linkedFacts === null) return null;
  return { pending, retainedAccepted, linkedFacts };
};

const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status,
  headers: { "content-type": "application/json", "cache-control": "no-store" } });
export async function profileSuggestionWithdrawalEndpoint(req: Request, d: ProfileSuggestionWithdrawalDeps): Promise<Response> {
  if (!req || typeof req.url !== "string") return json({ error: "cleanup_unavailable" }, 503);
  let url: URL;
  try { url = new URL(req.url); } catch { return json({ error: "not_found" }, 404); }
  if (url.pathname !== PROFILE_REVIEW_WITHDRAWAL_PATH || url.search) return json({ error: "not_found" }, 404);
  if (req.method !== "POST") return json({ error: "method_not_allowed" }, 405);
  if (!d || !validSecret(d.secret) || typeof d.now !== "function"
    || typeof d.valid !== "function" || typeof d.resolveWithdrawalOwner !== "function" || typeof d.applyOwnerWithdrawal !== "function")
    return json({ error: "cleanup_unavailable" }, 503);
  try {
    const bytes = await readCapped(req, 4096);
    if (bytes === "too_large") return json({ error: "too_large" }, 413);
    const body = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    const at = d.now();
    if (!validEpochMs(at) || d.valid() !== true) return json({ error: "cleanup_unavailable" }, 503);
    const signature = await svcVerify(d.secret, { method: "POST", path: PROFILE_REVIEW_WITHDRAWAL_PATH,
      headers: req.headers, body, nowS: Math.floor(at / 1000) });
    if (!signature.ok) return json({ error: "unauthorized" }, 401);
    const request = parseProfileReviewWithdrawalRequest(parseCloudJson(body));
    if (!request || signature.id !== `learning-withdrawal:${request.requestNonce}`) return json({ error: "invalid_request" }, 400);
    const hash = createHash("sha256").update(body).digest("hex");
    const readCurrentNow = (): number | null => {
      try {
        const now = d.now();
        return d.valid() === true && validEpochMs(now) && now >= at ? now : null;
      } catch {
        return null;
      }
    };
    if (readCurrentNow() === null) return json({ error: "cleanup_denied" }, 403);
    const resolved = await d.resolveWithdrawalOwner(request, hash);
    const resolvedAt = readCurrentNow();
    if (resolvedAt === null) return json({ error: "cleanup_denied" }, 403);
    const proof = parseProfileReviewWithdrawalProof(resolved, request, hash, resolvedAt);
    if (!proof) return json({ error: "cleanup_denied" }, 403);
    const fence = () => {
      const now = readCurrentNow();
      return now !== null && now >= proof.issuedAt && now < proof.expiresAt;
    };
    if (!fence()) return json({ error: "cleanup_denied" }, 403);
    const counts = await d.applyOwnerWithdrawal({ userId: proof.userId, organizationId: proof.organizationId,
      personId: proof.personId, app: proof.app, chatId: proof.chatId }, request, proof, fence);
    if (!counts || !fence()) return json({ error: "cleanup_denied" }, 403);
    const safeCounts = readCleanupCounts(counts);
    if (!safeCounts) return json({ error: "cleanup_unavailable" }, 503);
    return json({ kind: "owner_withdrawal", operation: request.operation, counts: safeCounts });
  } catch { return json({ error: "cleanup_unavailable" }, 503); }
}

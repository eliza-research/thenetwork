import { createHash } from "node:crypto";
import {
  PROFILE_REVIEW_DISCONNECT_PATH,
  parseProfileReviewDisconnectProof,
  parseProfileReviewDisconnectRequest,
  type ProfileReviewDisconnectProof,
  type ProfileReviewDisconnectRequest,
} from "../../core/src/svc/profile-review-disconnect.ts";
import { SVC_MIN_SECRET, svcVerify } from "../../core/src/svc/svc-auth.ts";
import { readCapped } from "../../platform/src/body.ts";
import type { SuggestionOwner } from "./profile-suggestions.ts";

export type SuggestionRevokedOwnerResolver = (
  request: ProfileReviewDisconnectRequest,
  requestSha256: string,
) => Promise<ProfileReviewDisconnectProof | null>;

export interface ConnectionCleanupCounts {
  pending: number;
  retainedAccepted: number;
  linkedFacts: number;
}

export interface ProfileSuggestionDisconnectDeps {
  secret: string;
  now: () => number;
  valid: () => boolean;
  resolveRevokedOwner: (request: ProfileReviewDisconnectRequest, requestSha256: string) => Promise<unknown | null>;
  applyRevokedConnection: (
    owner: SuggestionOwner,
    request: ProfileReviewDisconnectRequest,
    proof: ProfileReviewDisconnectProof,
    fence: () => boolean,
  ) => Promise<ConnectionCleanupCounts | null>;
}

const MAX_SVC_UNIX_S = 999_999_999_999;
const utf8Encoder = new TextEncoder();

const validSvcEpochMs = (v: unknown): v is number =>
  typeof v === "number" && Number.isSafeInteger(v) && v >= 0 && Math.floor(v / 1000) <= MAX_SVC_UNIX_S;

const json = (value: unknown, status = 200) =>
  new Response(JSON.stringify(value), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });

function readCountField(value: object, key: string): number | undefined {
  const d = Object.getOwnPropertyDescriptor(value, key);
  if (!d || !d.enumerable || !Object.hasOwn(d, "value")) return undefined;
  return typeof d.value === "number" && Number.isSafeInteger(d.value) && d.value >= 0 ? d.value : undefined;
}

function snapshotCleanupCounts(value: unknown): ConnectionCleanupCounts | undefined {
  try {
    if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) return undefined;
    const pending = readCountField(value, "pending");
    const retainedAccepted = readCountField(value, "retainedAccepted");
    const linkedFacts = readCountField(value, "linkedFacts");
    if (pending === undefined || retainedAccepted === undefined || linkedFacts === undefined) return undefined;
    return { pending, retainedAccepted, linkedFacts };
  } catch {
    return undefined;
  }
}

export async function profileSuggestionDisconnectEndpoint(
  req: Request,
  d: ProfileSuggestionDisconnectDeps,
): Promise<Response> {
  if (!req || typeof req.url !== "string") return json({ error: "invalid_request" }, 400);
  let url: URL;
  try {
    url = new URL(req.url);
  } catch {
    return json({ error: "invalid_request" }, 400);
  }
  if (url.pathname !== PROFILE_REVIEW_DISCONNECT_PATH || url.search) return json({ error: "not_found" }, 404);
  if (req.method !== "POST") return json({ error: "method_not_allowed" }, 405);
  if (
    !d ||
    typeof d.secret !== "string" ||
    utf8Encoder.encode(d.secret).length < SVC_MIN_SECRET ||
    typeof d.now !== "function" ||
    typeof d.valid !== "function" ||
    typeof d.resolveRevokedOwner !== "function" ||
    typeof d.applyRevokedConnection !== "function"
  ) {
    return json({ error: "cleanup_unavailable" }, 503);
  }
  try {
    const bytes = await readCapped(req, 4096);
    if (bytes === "too_large") return json({ error: "too_large" }, 413);
    let body: string;
    try {
      body = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch {
      return json({ error: "invalid_request" }, 400);
    }
    const at = d.now();
    if (!validSvcEpochMs(at) || !d.valid()) return json({ error: "cleanup_unavailable" }, 503);
    const signature = await svcVerify(d.secret, {
      method: "POST",
      path: PROFILE_REVIEW_DISCONNECT_PATH,
      headers: req.headers,
      body,
      nowS: Math.floor(at / 1000),
    });
    if (!signature.ok) {
      return signature.reason === "no_secret"
        ? json({ error: "cleanup_unavailable" }, 503)
        : json({ error: "unauthorized" }, 401);
    }
    let parsedBody: unknown;
    try {
      parsedBody = JSON.parse(body);
    } catch {
      return json({ error: "invalid_request" }, 400);
    }
    const request = parseProfileReviewDisconnectRequest(parsedBody);
    if (!request || signature.id !== `connection-cleanup:${request.requestNonce}`) {
      return json({ error: "invalid_request" }, 400);
    }
    let floorNow = at;
    let failed = false;
    const advanceNow = (): number | undefined => {
      if (failed) return undefined;
      const tick = d.now();
      if (!validSvcEpochMs(tick) || tick < floorNow) {
        failed = true;
        return undefined;
      }
      floorNow = tick;
      if (!d.valid()) {
        failed = true;
        return undefined;
      }
      return tick;
    };
    if (advanceNow() === undefined) return json({ error: "cleanup_denied" }, 403);
    const hash = createHash("sha256").update(body).digest("hex");
    const resolved = await d.resolveRevokedOwner(request, hash);
    const proofNow = advanceNow();
    if (proofNow === undefined) return json({ error: "cleanup_denied" }, 403);
    const proof = parseProfileReviewDisconnectProof(resolved, request, hash, proofNow);
    if (!proof) return json({ error: "cleanup_denied" }, 403);
    const fence = (): boolean => {
      const tick = advanceNow();
      if (tick === undefined || tick < proof.issuedAt || tick >= proof.expiresAt) {
        failed = true;
        return false;
      }
      return true;
    };
    if (!fence()) return json({ error: "cleanup_denied" }, 403);
    const rawCounts = await d.applyRevokedConnection(
      {
        userId: proof.userId,
        organizationId: proof.organizationId,
        personId: proof.personId,
        app: proof.app,
        chatId: proof.chatId,
      },
      request,
      proof,
      fence,
    );
    if (!rawCounts || !fence()) return json({ error: "cleanup_denied" }, 403);
    const counts = snapshotCleanupCounts(rawCounts);
    if (!counts) return json({ error: "cleanup_unavailable" }, 503);
    return json({ kind: "connection_cleanup", operation: request.operation, counts });
  } catch {
    return json({ error: "cleanup_unavailable" }, 503);
  }
}

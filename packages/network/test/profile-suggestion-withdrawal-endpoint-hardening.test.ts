import { createHash, randomUUID } from "node:crypto";
import { expect, test } from "vitest";
import { cloudJson } from "../../core/src/svc/cloud.ts";
import { svcSign } from "../../core/src/svc/svc-auth.ts";
import {
  PROFILE_REVIEW_WITHDRAWAL_PATH,
  type ProfileReviewWithdrawalProof,
  type ProfileReviewWithdrawalRequest,
} from "../../core/src/svc/profile-review-withdrawal.ts";
import {
  profileSuggestionWithdrawalEndpoint,
  type ProfileSuggestionWithdrawalDeps,
} from "../service/profile-suggestion-withdrawal-endpoint.ts";

const NOW = Date.UTC(2026, 9, 20, 12);
const SECRET = "withdrawal-hardening-secret-key-".repeat(2);

async function makeSignedRequest(secret = SECRET, nowMs = NOW) {
  const payload: ProfileReviewWithdrawalRequest = {
    version: 2,
    operation: "withdraw",
    app: "friendship",
    personId: randomUUID(),
    memberId: "member-1",
    connectionId: randomUUID(),
    withdrawalId: randomUUID(),
    requestNonce: randomUUID(),
  };
  const body = cloudJson(payload);
  const headers = await svcSign(secret, {
    method: "POST",
    path: PROFILE_REVIEW_WITHDRAWAL_PATH,
    id: `learning-withdrawal:${payload.requestNonce}`,
    body,
    nowS: Math.floor(nowMs / 1000),
  });
  const req = new Request(`http://fixture.invalid${PROFILE_REVIEW_WITHDRAWAL_PATH}`, {
    method: "POST",
    headers,
    body,
  });
  const hash = createHash("sha256").update(body).digest("hex");
  return { req, payload, hash };
}

function makeProof(
  payload: ProfileReviewWithdrawalRequest,
  hash: string,
  nowMs = NOW,
): ProfileReviewWithdrawalProof {
  return {
    ...payload,
    purpose: "network-profile-review-withdrawal-v2",
    requestSha256: hash,
    userId: randomUUID(),
    organizationId: randomUUID(),
    chatId: `personal:${randomUUID()}`,
    cutoffAt: nowMs - 1_000,
    issuedAt: nowMs,
    expiresAt: nowMs + 10_000,
    channel: "blooio",
    messageId: "msg:withdraw-1",
    commandSha256: "a".repeat(64),
  };
}

test("rejects whitespace-only secret, non-positive clocks, and non-boolean truthy valid()", async () => {
  const wsSecret = " ".repeat(40);
  const { req: wsReq } = await makeSignedRequest(wsSecret);
  let resolveCalls = 0;
  const baseDeps = (overrides: Partial<ProfileSuggestionWithdrawalDeps>): ProfileSuggestionWithdrawalDeps => ({
    secret: SECRET,
    now: () => NOW,
    valid: () => true,
    resolveWithdrawalOwner: async (r, h) => {
      resolveCalls++;
      return makeProof(r, h);
    },
    applyOwnerWithdrawal: async () => ({ pending: 0, retainedAccepted: 0, linkedFacts: 0 }),
    ...overrides,
  });

  const wsRes = await profileSuggestionWithdrawalEndpoint(wsReq, baseDeps({ secret: wsSecret }));
  expect(wsRes.status).toBe(503);

  const { req: negReq } = await makeSignedRequest(SECRET, NOW);
  const negRes = await profileSuggestionWithdrawalEndpoint(negReq, baseDeps({ now: () => 0 }));
  expect(negRes.status).toBe(503);

  const { req: truthyReq } = await makeSignedRequest(SECRET, NOW);
  const truthyRes = await profileSuggestionWithdrawalEndpoint(
    truthyReq,
    baseDeps({ valid: () => ("true" as unknown as boolean) }),
  );
  expect(truthyRes.status).toBe(503);
  expect(resolveCalls).toBe(0);
});

test("uses a single monotonic now snapshot for proof validation without double-reading d.now()", async () => {
  const { req, payload, hash } = await makeSignedRequest();
  const ticks = [NOW, NOW, NOW, NOW - 5_000, NOW, NOW];
  let idx = 0;
  let applyCalls = 0;
  const res = await profileSuggestionWithdrawalEndpoint(req, {
    secret: SECRET,
    now: () => ticks[Math.min(idx++, ticks.length - 1)]!,
    valid: () => true,
    resolveWithdrawalOwner: async () => ({
      ...makeProof(payload, hash, NOW),
      cutoffAt: NOW - 10_000,
      issuedAt: NOW - 5_000,
      expiresAt: NOW + 10_000,
    }),
    applyOwnerWithdrawal: async () => {
      applyCalls++;
      return { pending: 0, retainedAccepted: 0, linkedFacts: 0 };
    },
  });
  expect(res.status).toBe(403);
  expect(applyCalls).toBe(0);
});

test("fence() fails closed (returns false instead of throwing) when clock or valid() throws during apply", async () => {
  const { req, payload, hash } = await makeSignedRequest();
  let throwNow = false;
  let fenceReturned: boolean | "threw" = "threw";
  const res = await profileSuggestionWithdrawalEndpoint(req, {
    secret: SECRET,
    now: () => {
      if (throwNow) throw new Error("clock fault");
      return NOW;
    },
    valid: () => true,
    resolveWithdrawalOwner: async () => makeProof(payload, hash, NOW),
    applyOwnerWithdrawal: async (_owner, _req, _proof, fence) => {
      throwNow = true;
      try {
        fenceReturned = fence();
      } catch {
        fenceReturned = "threw";
      }
      return { pending: 0, retainedAccepted: 0, linkedFacts: 0 };
    },
  });
  expect(fenceReturned).toBe(false);
  expect(res.status).toBe(403);
});

test("rejects getter-spoofed / TOCTOU or array counts objects returned by applyOwnerWithdrawal", async () => {
  const { req: req1, payload: p1, hash: h1 } = await makeSignedRequest();
  let reads = 0;
  const spoofedCounts = {
    get pending() {
      reads++;
      return reads === 1 ? 0 : -999;
    },
    retainedAccepted: 0,
    linkedFacts: 0,
  };
  const res1 = await profileSuggestionWithdrawalEndpoint(req1, {
    secret: SECRET,
    now: () => NOW,
    valid: () => true,
    resolveWithdrawalOwner: async () => makeProof(p1, h1, NOW),
    applyOwnerWithdrawal: async () => spoofedCounts,
  });
  expect(res1.status).toBe(503);

  const { req: req2, payload: p2, hash: h2 } = await makeSignedRequest();
  const arrayCounts = Object.assign([], { pending: 1, retainedAccepted: 2, linkedFacts: 3 });
  const res2 = await profileSuggestionWithdrawalEndpoint(req2, {
    secret: SECRET,
    now: () => NOW,
    valid: () => true,
    resolveWithdrawalOwner: async () => makeProof(p2, h2, NOW),
    applyOwnerWithdrawal: async () =>
      arrayCounts as unknown as { pending: number; retainedAccepted: number; linkedFacts: number },
  });
  expect(res2.status).toBe(503);
});

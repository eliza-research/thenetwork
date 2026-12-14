import { describe, expect, test } from "vitest";
import { parseProfileReviewSourceProof } from "../src/svc/profile-review-source.ts";

describe("core-source-proof-chatid", () => {
  test("core-source-proof-chatid", () => {
    const u = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"; const now = 1_700_000_000_000;
    const req = { review: { requestNonce: "n", app: "ntwrk" }, personId: u } as never;
    const proof = { version: 1, purpose: "network-profile-learning-source-v1", requestSha256: "a".repeat(64), requestNonce: "n", userId: u, organizationId: u, personId: u, app: "ntwrk", chatId: `personal:${"-".repeat(36)}`, issuedAt: now - 1000, expiresAt: now + 1000, pendingExpiresAt: now + 2000 };
    expect(parseProfileReviewSourceProof(proof, req, "a".repeat(64), now)).toBeUndefined();
    expect(parseProfileReviewSourceProof({ ...proof, chatId: `personal:${u}` }, req, "a".repeat(64), now)).toBeDefined();
  });
});

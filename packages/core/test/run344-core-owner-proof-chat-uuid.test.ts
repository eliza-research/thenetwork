import { describe, expect, test } from "vitest";
import { parseProfileReviewOwnerProof } from "../src/svc/profile-review-owner.ts";

describe("core-owner-proof-chat-uuid", () => {
  test("core-owner-proof-chat-uuid", () => {
    const uuid = "123e4567-e89b-42d3-a456-426614174000";
    const digest = "a".repeat(64);
    const request = { version: 1, channel: "blooio", messageId: "m1", app: "ntwrk", memberId: "mem1", batchId: uuid, action: "preview", commandSha256: digest, networkAuthority: { version: 1, routeId: "r1", generation: "g1", audience: "aud1", realmId: "realm1" }, requestNonce: uuid } as never;
    const proof = { ...(request as object), purpose: "network-profile-review-owner-v1", selectorSha256: digest, userId: uuid, organizationId: uuid, chatId: `personal:${uuid}`, issuedAt: 1000, expiresAt: 2000 };
    expect(parseProfileReviewOwnerProof(proof, request, digest, 1500)).toBeDefined();
    expect(parseProfileReviewOwnerProof({ ...proof, chatId: "personal:------------------------------------" }, request, digest, 1500)).toBeUndefined();
  });
});

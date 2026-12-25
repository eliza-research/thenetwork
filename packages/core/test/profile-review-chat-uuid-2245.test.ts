import { describe, expect, test } from "vitest";
import { parseProfileReviewOwnerProof } from "../src/svc/profile-review-owner.ts";
import { parseProfileReviewSourceProof } from "../src/svc/profile-review-source.ts";

const uuid = "123e4567-e89b-42d3-a456-426614174000";
const uuid2 = "123e4567-e89b-42d3-a456-426614174001";
const uuid3 = "123e4567-e89b-42d3-a456-426614174002";

const ownerRequest = {
  version: 1, channel: "blooio", messageId: "msg-1", app: "ntwrk", memberId: "member-1",
  batchId: uuid, action: "preview", commandSha256: "a".repeat(64),
  networkAuthority: { version: 1, routeId: "r1", generation: "g1", audience: "a1", realmId: "realm1" },
  requestNonce: uuid2,
} as const;

const ownerProof = (chatId: string) => ({
  ...ownerRequest, purpose: "network-profile-review-owner-v1", selectorSha256: "b".repeat(64),
  userId: uuid, organizationId: uuid2, chatId, issuedAt: 1000, expiresAt: 2000,
});

const sourceRequest = { review: { requestNonce: uuid }, personId: uuid2, app: "ntwrk" } as never;
const sourceProof = (chatId: string) => ({
  version: 1, purpose: "network-profile-learning-source-v1", requestSha256: "a".repeat(64),
  requestNonce: uuid, userId: uuid, organizationId: uuid2, personId: uuid2, app: "ntwrk",
  chatId, issuedAt: 1000, expiresAt: 2000, pendingExpiresAt: 3000,
});

describe("profile-review proof chat ids", () => {
  test("a personal chat id naming a UUID is accepted by both proofs", () => {
    expect(parseProfileReviewOwnerProof(ownerProof(`personal:${uuid3}`), ownerRequest as never, "b".repeat(64), 1500)).toBeDefined();
    expect(parseProfileReviewSourceProof(sourceProof(`personal:${uuid3}`), sourceRequest, "a".repeat(64), 1500)).toBeDefined();
  });

  test("36 hyphens or 36 hex digits after personal: are not a chat id", () => {
    for (const chatId of [`personal:${"-".repeat(36)}`, `personal:${"a".repeat(36)}`]) {
      expect(parseProfileReviewOwnerProof(ownerProof(chatId), ownerRequest as never, "b".repeat(64), 1500)).toBeUndefined();
      expect(parseProfileReviewSourceProof(sourceProof(chatId), sourceRequest, "a".repeat(64), 1500)).toBeUndefined();
    }
  });
});

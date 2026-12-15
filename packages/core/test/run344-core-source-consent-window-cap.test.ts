import { describe, expect, test } from "vitest";
import { parseProfileReviewSourceRequest } from "../src/svc/profile-review-source.ts";

describe("core-source-consent-window-cap", () => {
  test("core-source-consent-window-cap", () => {
    const uuid = "123e4567-e89b-42d3-a456-426614174000";
    const review = { version: 1, channel: "blooio", messageId: "m1", app: "ntwrk", memberId: "mem1", batchId: uuid, action: "preview", commandSha256: "a".repeat(64), networkAuthority: { version: 1, routeId: "r1", generation: "g1", audience: "aud1", realmId: "realm1" }, requestNonce: uuid };
    const make = (windowEnd: number) => ({ version: 1, review, personId: uuid, consent: { connectionId: uuid, source: "gmail", windowStart: 0, windowEnd, timezone: "UTC", allowedKinds: ["interest"], retainOnDisconnect: false } });
    expect(parseProfileReviewSourceRequest(make(31 * 86_400_000))).toBeDefined();
    expect(parseProfileReviewSourceRequest(make(31 * 86_400_000 + 1))).toBeUndefined();
  });
});

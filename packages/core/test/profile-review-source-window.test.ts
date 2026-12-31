import { describe, expect, test } from "vitest";
import { parseProfileReviewSourceRequest } from "../src/svc/profile-review-source.ts";
import { NETWORK_COLLECTION_MAX_WINDOW_MS } from "../src/svc/learning-collection-command.ts";

const review = {
  version: 1,
  channel: "blooio",
  messageId: "msg_1",
  app: "ntwrk",
  memberId: "mem_1",
  batchId: "11111111-2222-4333-8444-555555555555",
  action: "collect",
  commandSha256: "a".repeat(64),
  networkAuthority: { version: 1, routeId: "route-1", generation: "gen-1", audience: "aud-1", realmId: "realm-1" },
  requestNonce: "22222222-3333-4444-8555-666666666666",
};

const requestWithWindow = (windowStart: number, windowEnd: number) => ({
  version: 1,
  review,
  personId: "33333333-4444-4555-8666-777777777777",
  consent: {
    connectionId: "44444444-5555-4666-8777-888888888888",
    source: "gmail",
    windowStart,
    windowEnd,
    timezone: "America/New_York",
    allowedKinds: ["interest"],
    retainOnDisconnect: false,
  },
});

describe("parseProfileReviewSourceRequest consent window", () => {
  test("a consent window past the 31-day collection maximum is refused", () => {
    const start = Date.UTC(2026, 11, 1);
    expect(parseProfileReviewSourceRequest(requestWithWindow(start, start + NETWORK_COLLECTION_MAX_WINDOW_MS))).toBeDefined();
    expect(parseProfileReviewSourceRequest(requestWithWindow(start, start + NETWORK_COLLECTION_MAX_WINDOW_MS + 1))).toBeUndefined();
    expect(parseProfileReviewSourceRequest(requestWithWindow(0, 10 * 365 * 86_400_000))).toBeUndefined();
  });
});

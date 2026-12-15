import { describe, expect, test } from "vitest";
import { parseLearningCollectionSelection } from "../src/svc/learning-consent-context.ts";

describe("core-learning-selection-pending-expiry", () => {
  test("core-learning-selection-pending-expiry", () => {
    { const base = { sources: [{ source: "gmail", connectionId: "123e4567-e89b-42d3-a456-426614174000" }], windowStart: 1000, windowEnd: 2000, timezone: "UTC", fields: ["interest"], retainAcceptedOnDisconnect: false, pendingExpiresAt: 3000, expiresAt: 4000 }; expect(parseLearningCollectionSelection({ ...base, pendingExpiresAt: 4001 })).toBeUndefined(); }
    { const base = { sources: [{ source: "gmail", connectionId: "123e4567-e89b-42d3-a456-426614174000" }], windowStart: 1000, windowEnd: 2000, timezone: "UTC", fields: ["interest"], retainAcceptedOnDisconnect: false, pendingExpiresAt: 4000, expiresAt: 4000 }; expect(parseLearningCollectionSelection(base)).toEqual(base); }
  });
});

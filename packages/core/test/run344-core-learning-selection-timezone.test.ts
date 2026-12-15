import { describe, expect, test } from "vitest";
import { parseLearningCollectionSelection } from "../src/svc/learning-consent-context.ts";

describe("core-learning-selection-timezone", () => {
  test("core-learning-selection-timezone", () => {
    { const base = { sources: [{ source: "gmail", connectionId: "123e4567-e89b-42d3-a456-426614174000" }], windowStart: 1000, windowEnd: 2000, timezone: "UTC", fields: ["interest"], retainAcceptedOnDisconnect: false, pendingExpiresAt: 3000, expiresAt: 4000 }; expect(parseLearningCollectionSelection({ ...base, timezone: "   " })).toBeUndefined(); expect(parseLearningCollectionSelection({ ...base, timezone: "Not/AZone" })).toBeUndefined(); }
    { const base = { sources: [{ source: "gmail", connectionId: "123e4567-e89b-42d3-a456-426614174000" }], windowStart: 1000, windowEnd: 2000, timezone: "America/New_York", fields: ["interest"], retainAcceptedOnDisconnect: false, pendingExpiresAt: 3000, expiresAt: 4000 }; expect(parseLearningCollectionSelection(base)).toEqual(base); }
  });
});

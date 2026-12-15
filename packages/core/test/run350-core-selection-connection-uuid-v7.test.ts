import { describe, expect, test } from "vitest";
import { parseLearningCollectionSelection } from "../src/svc/learning-consent-context.ts";

describe("core-selection-connection-uuid-v7", () => {
  test("core-selection-connection-uuid-v7", () => {
    { const sel = { sources: [{ source: "gmail", connectionId: "0192b3c4-7d5e-7f60-8a1b-2c3d4e5f6a7b" }], windowStart: 0, windowEnd: 1000, timezone: "UTC", fields: ["interest"], retainAcceptedOnDisconnect: false, pendingExpiresAt: 2000, expiresAt: 3000 }; expect(parseLearningCollectionSelection(sel)).toEqual(sel); }
    { const sel = { sources: [{ source: "gmail", connectionId: "123e4567-e89b-42d3-a456-426614174000" }], windowStart: 0, windowEnd: 1000, timezone: "UTC", fields: ["interest"], retainAcceptedOnDisconnect: false, pendingExpiresAt: 2000, expiresAt: 3000 }; expect(parseLearningCollectionSelection(sel)).toEqual(sel); expect(parseLearningCollectionSelection({ ...sel, sources: [{ source: "gmail", connectionId: "not-a-uuid" }] })).toBeUndefined(); }
  });
});

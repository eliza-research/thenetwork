import { describe, expect, test } from "vitest";
import { parseLearningCollectionSelection } from "../src/svc/learning-consent-context.ts";

describe("core-learning-selection-duplicate-connection", () => {
  test("core-learning-selection-duplicate-connection", () => {
    { const base = { sources: [{ source: "gmail", connectionId: "123e4567-e89b-42d3-a456-426614174000" }, { source: "google_calendar", connectionId: "123e4567-e89b-42d3-a456-426614174000" }], windowStart: 1000, windowEnd: 2000, timezone: "UTC", fields: ["interest"], retainAcceptedOnDisconnect: false, pendingExpiresAt: 3000, expiresAt: 4000 }; expect(parseLearningCollectionSelection(base)).toBeUndefined(); }
    { const base = { sources: [{ source: "gmail", connectionId: "123e4567-e89b-42d3-a456-426614174000" }, { source: "google_calendar", connectionId: "123e4567-e89b-42d3-a456-426614174001" }], windowStart: 1000, windowEnd: 2000, timezone: "UTC", fields: ["interest"], retainAcceptedOnDisconnect: false, pendingExpiresAt: 3000, expiresAt: 4000 }; expect(parseLearningCollectionSelection(base)).toEqual(base); }
    { const base = { sources: [{ source: "gmail", connectionId: "123E4567-E89B-42D3-A456-426614174000" }, { source: "google_calendar", connectionId: "123e4567-e89b-42d3-a456-426614174000" }], windowStart: 1000, windowEnd: 2000, timezone: "UTC", fields: ["interest"], retainAcceptedOnDisconnect: false, pendingExpiresAt: 3000, expiresAt: 4000 }; expect(parseLearningCollectionSelection(base)).toBeUndefined(); }
  });
});

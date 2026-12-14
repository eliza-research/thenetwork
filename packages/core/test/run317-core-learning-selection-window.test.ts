import { describe, expect, test } from "vitest";
import { parseLearningCollectionSelection } from "../src/svc/learning-consent-context.ts";

describe("core-learning-selection-window", () => {
  test("core-learning-selection-window", () => {
    const u = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const sel = { sources: [{ source: "gmail", connectionId: u }], windowStart: 2000, windowEnd: 1000, timezone: "UTC", fields: ["interest"], retainAcceptedOnDisconnect: false, pendingExpiresAt: 3000, expiresAt: 4000 };
    expect(parseLearningCollectionSelection(sel)).toBeUndefined();
    expect(parseLearningCollectionSelection({ ...sel, windowStart: 1000, windowEnd: 2000 })).toBeDefined();
  });
});

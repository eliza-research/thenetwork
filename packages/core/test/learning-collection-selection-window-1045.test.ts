import { describe, expect, test } from "vitest";
import { parseLearningCollectionSelection } from "../src/svc/learning-consent-context.ts";
import { NETWORK_COLLECTION_MAX_WINDOW_MS } from "../src/svc/learning-collection-command.ts";

const start = Date.UTC(2026, 10, 1);
const selection = (over: Record<string, unknown> = {}) => ({
  sources: [{ source: "gmail", connectionId: "44444444-5555-4666-8777-888888888888" }],
  windowStart: start,
  windowEnd: start + 7 * 86_400_000,
  timezone: "America/New_York",
  fields: ["interest"],
  retainAcceptedOnDisconnect: false,
  pendingExpiresAt: start + 8 * 86_400_000,
  expiresAt: start + 8 * 86_400_000,
  ...over,
});

describe("parseLearningCollectionSelection window and timezone", () => {
  test("a selection the collection grammar could produce is accepted", () => {
    expect(parseLearningCollectionSelection(selection())).toBeDefined();
    expect(parseLearningCollectionSelection(selection({
      windowEnd: start + NETWORK_COLLECTION_MAX_WINDOW_MS,
    }))).toBeDefined();
  });

  test("an empty, inverted, or over-long collection window is refused", () => {
    expect(parseLearningCollectionSelection(selection({ windowEnd: start }))).toBeUndefined();
    expect(parseLearningCollectionSelection(selection({ windowEnd: start - 1 }))).toBeUndefined();
    expect(parseLearningCollectionSelection(selection({
      windowEnd: start + NETWORK_COLLECTION_MAX_WINDOW_MS + 1,
    }))).toBeUndefined();
  });

  test("a timezone the collection grammar would refuse is refused", () => {
    expect(parseLearningCollectionSelection(selection({ timezone: "Not/AZone" }))).toBeUndefined();
    expect(parseLearningCollectionSelection(selection({ timezone: "" }))).toBeUndefined();
  });

  test("a pending deadline past the selection expiry is refused", () => {
    expect(parseLearningCollectionSelection(selection({
      pendingExpiresAt: start + 8 * 86_400_000 + 1,
    }))).toBeUndefined();
  });
});

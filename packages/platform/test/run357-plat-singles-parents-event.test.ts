import { describe, expect, test } from "vitest";
import { isSinglesEventCandidate } from "../src/external-recs/events.ts";

describe("plat-singles-parents-event", () => {
  test("plat-singles-parents-event", () => {
    expect(isSinglesEventCandidate({ title: "Single parents mixer", summary: "Meet other parents", tags: [] })).toBe(true);
    expect(isSinglesEventCandidate({ title: "Singles hike", summary: "Trail walk", tags: [] })).toBe(true);
    expect(isSinglesEventCandidate({ title: "Family picnic", summary: "All welcome", tags: [] })).toBe(false);
  });
});

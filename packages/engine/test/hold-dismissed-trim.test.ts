import { describe, expect, test } from "vitest";
import { addToHold } from "../src/attention.ts";
import type { AttentionItem } from "../src/types.ts";
const NOW = Date.UTC(2026, 11, 13, 12, 0);
const DAY = 86_400_000;
const item = (key: string): AttentionItem => ({
  id: "i1", memberId: "m1" as AttentionItem["memberId"], kind: "event_suggestion", category: "social",
  others: [], involvesMember: false, effort: "glance", enjoy: 0.5, accept: 1,
  urgency: { expiresAt: NOW + 7 * DAY }, createdAt: NOW, reviewState: "not_needed", key,
});
describe("hold dismissed key trimming", () => {
  test("a padded dismissed key still dismisses, and a padded item key is still dismissed", () => {
    expect(addToHold([], item("k1"), { categoryWeight: {} }, NOW, { dismissed: new Map([[" k1 ", NOW + DAY]]) }).reason).toBe("dismissed");
    expect(addToHold([], item(" k1 "), { categoryWeight: {} }, NOW, { dismissed: new Map([["k1", NOW + DAY]]) }).reason).toBe("dismissed");
    expect(addToHold([], item("k1"), { categoryWeight: {} }, NOW, { dismissed: new Map([[" k1 ", NOW - DAY]]) }).added).toBe(true);
  });
});

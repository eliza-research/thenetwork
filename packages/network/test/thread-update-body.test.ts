import { describe, expect, test } from "vitest";
import { threadUpdateBody } from "../service/thread-updates.ts";

const item = (summary: string) => ({
  id: "inb_1", personId: "per_1", app: "friendship", eventType: "plan", subjectId: "sub_1",
  dedupeKey: "k1", urgency: "requested" as const, summary, createdAt: 1_760_000_000_000,
});

describe("threadUpdateBody", () => {
  test("counts only whole remaining updates", () => {
    expect(threadUpdateBody([item("Plan confirmed")], 1.9)).toContain("+1 more.");
    expect(threadUpdateBody([item("Plan confirmed")], Number.NaN)).toBe("Plan confirmed");
    expect(threadUpdateBody([item("Plan confirmed")], Number.POSITIVE_INFINITY)).toBe("Plan confirmed");
    expect(threadUpdateBody([item("Plan confirmed")], -2)).toBe("Plan confirmed");
  });

  test("an empty page with remaining updates does not claim there are none", () => {
    expect(threadUpdateBody([], 3)).toContain("+3 more.");
    expect(threadUpdateBody([], 0)).toBe("You have no new updates from The Network.");
  });

  test("the summary cap does not split a surrogate pair", () => {
    const body = threadUpdateBody([item(`${"a".repeat(499)}\u{1F600}tail`)], 0);
    expect(body).toBe("a".repeat(499));
  });
});

import { describe, expect, test } from "vitest";
import { composeThreadText, MAX_THREAD_LINES } from "../src/compose.ts";

const item = (summary: string) => ({
  id: "inb_1", personId: "per_1", app: "friendship", eventType: "plan", subjectId: "sub_1",
  dedupeKey: "k1", urgency: "requested" as const, summary, createdAt: 1_760_000_000_000,
});

describe("composeThreadText blank summaries", () => {
  test("blank summaries produce no blank lines and do not count as shown updates", () => {
    expect(composeThreadText([item("   "), item("Dinner at 7 is confirmed."), item("\n\t")]))
      .toBe("Dinner at 7 is confirmed.");
  });

  test("blank summaries do not push real updates behind the more line", () => {
    const real = Array.from({ length: MAX_THREAD_LINES }, (_, i) => item(`Update ${i + 1}`));
    const text = composeThreadText([item(""), ...real]);
    expect(text.split("\n")).toHaveLength(MAX_THREAD_LINES);
    expect(text).not.toContain("more.");
  });

  test("all-blank summaries still say there is an update", () => {
    expect(composeThreadText([item(" ")])).toBe("You have a new update from The Network.");
    expect(composeThreadText([item(""), item("  ")])).toBe("You have 2 new updates from The Network.");
  });
});

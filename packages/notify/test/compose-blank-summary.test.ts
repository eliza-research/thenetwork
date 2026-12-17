import { describe, expect, test } from "vitest";
import { MAX_THREAD_LINES, composeThreadText } from "../src/compose.ts";
import type { InboxItem } from "../src/types.ts";

const item = (summary: string, i = 0): InboxItem => ({
  id: `inb_${i}`, personId: "per_1", app: "friends", eventType: "plan", subjectId: `sub_${i}`,
  dedupeKey: `k${i}`, urgency: "normal", summary, createdAt: 1_760_000_000_000,
});

describe("composeThreadText blank summaries", () => {
  test("a blank summary renders no empty line and is counted in the more line", () => {
    const text = composeThreadText([item("   "), item("Dinner at 7 is confirmed.", 1)]);
    expect(text.split("\n")[0]).toBe("Dinner at 7 is confirmed.");
    expect(text).toContain("+1 more.");
    expect(text).not.toContain("\n\n");
  });

  test("a blank summary does not take a page slot from a real summary", () => {
    const real = Array.from({ length: MAX_THREAD_LINES }, (_, i) => item(`Update ${i}`, i + 1));
    const text = composeThreadText([item(""), ...real]);
    for (const r of real) expect(text).toContain(r.summary);
  });

  test("all-blank summaries still point at the reply prompt instead of an empty message", () => {
    const text = composeThreadText([item(""), item("  ", 1)]);
    expect(text.trim()).not.toBe("");
    expect(text).toContain("+2 more.");
  });

  test("ordinary summaries are unchanged", () => {
    expect(composeThreadText([item("One"), item("Two", 1)])).toBe("One\nTwo");
  });
});

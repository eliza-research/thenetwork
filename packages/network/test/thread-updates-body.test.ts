import { describe, expect, test } from "vitest";
import { threadUpdateBody } from "../service/thread-updates.ts";
import type { InboxItem } from "../../notify/src/types.ts";

const item = (summary: string): InboxItem => ({ summary } as InboxItem);

describe("threadUpdateBody summary truncation", () => {
  test("does not split a surrogate pair at the 500-unit cut", () => {
    const out = threadUpdateBody([item("a".repeat(499) + "💻" + "b".repeat(10))], 0);
    expect(out.length).toBeLessThanOrEqual(500);
    expect(out.isWellFormed()).toBe(true);
    expect(out).toBe("a".repeat(499));
  });

  test("does not split a ZWJ emoji or a flag at the cut", () => {
    const zwj = threadUpdateBody([item("a".repeat(498) + "👩‍💻" + "b".repeat(10))], 0);
    expect(zwj.isWellFormed()).toBe(true);
    expect(zwj.includes("👩‍💻") || !zwj.includes("👩")).toBe(true);
    const flag = threadUpdateBody([item("a".repeat(499) + "🇺🇸" + "b".repeat(10))], 0);
    expect(flag.isWellFormed()).toBe(true);
    expect(flag.includes("🇺🇸") || !flag.includes("🇺")).toBe(true);
  });

  test("keeps short and plain long summaries unchanged", () => {
    expect(threadUpdateBody([item("hello   world")], 0)).toBe("hello world");
    expect(threadUpdateBody([item("x".repeat(600))], 2)).toBe("x".repeat(500) + '\n+2 more. Reply "updates" to see them.');
  });
});

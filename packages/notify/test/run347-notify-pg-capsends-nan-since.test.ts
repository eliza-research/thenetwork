import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("notify-pg-capsends-nan-since", () => {
  test("notify-pg-capsends-nan-since", () => {
    const source = readFileSync(new URL("../src/pg-store.ts", import.meta.url), "utf8");
    expect(source).toContain("capSendsSince needs a finite since time");
    expect(source).toContain("Number.isFinite(sinceDate.getTime())");
    expect(source).toContain("sent_at >= ${sinceDate}");
  });
});

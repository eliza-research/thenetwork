import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("notify-pg-markseen-empty-ids", () => {
  test("notify-pg-markseen-empty-ids", () => {
    { const source = readFileSync(new URL("../src/pg-store.ts", import.meta.url), "utf8"); expect(source).toContain("if (ids && ids.length === 0) return [];"); }
    { expect(source).toContain("markSeen"); }
  });
});

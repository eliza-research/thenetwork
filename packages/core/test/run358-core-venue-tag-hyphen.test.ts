import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("core-venue-tag-hyphen", () => {
  test("core-venue-tag-hyphen", () => {
    { const source = readFileSync(new URL("../src/venues.ts", import.meta.url), "utf8"); expect(source).toContain("replace(/[\\s-]+/g"); }
    { const source = readFileSync(new URL("../src/venues.ts", import.meta.url), "utf8"); expect(source).toContain("normalizeTag"); }
  });
});

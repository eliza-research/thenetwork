import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";
const source = readFileSync(new URL("../src/components/console/SearchBox.tsx", import.meta.url), "utf8");

describe("ui-searchbox-duplicate-hits", () => {
  test("ui-searchbox-duplicate-hits", () => {
    { expect(source).toContain("new Map(hits.map"); }
    { expect(source).toContain("shownHits"); }
  });
});

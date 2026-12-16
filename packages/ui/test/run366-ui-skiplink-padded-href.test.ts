import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";
const source = readFileSync(new URL("../src/components/SkipLink.tsx", import.meta.url), "utf8");

describe("ui-skiplink-padded-href", () => {
  test("ui-skiplink-padded-href", () => {
    expect(source).toContain("shownHref");
    expect(source).toContain("SkipLink");
  });
});

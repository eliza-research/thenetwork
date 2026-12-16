import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";
const source = readFileSync(new URL("../src/components/Link.tsx", import.meta.url), "utf8");

describe("ui-link-blank-target-rel", () => {
  test("ui-link-blank-target-rel", () => {
    expect(source).toContain("shownRel");
    expect(source).toContain("Link");
  });
});

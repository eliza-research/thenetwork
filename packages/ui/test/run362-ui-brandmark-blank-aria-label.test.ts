import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";
const source = readFileSync(new URL("../src/components/BrandMark.tsx", import.meta.url), "utf8");

describe("ui-brandmark-blank-aria-label", () => {
  test("ui-brandmark-blank-aria-label", () => {
    { expect(source).toContain("aria-label\"].trim()"); }
    { expect(source).toContain("BrandMark"); }
  });
});

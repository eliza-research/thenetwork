import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";
const source = readFileSync(new URL("../src/components/console/ConfigField.tsx", import.meta.url), "utf8");

describe("ui-configfield-blank-review", () => {
  test("ui-configfield-blank-review", () => {
    { expect(source).toContain("review?.trim()"); }
    { expect(source).toContain("ConfigField"); }
  });
});

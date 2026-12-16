import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";
const source = readFileSync(new URL("../src/components/Icon.tsx", import.meta.url), "utf8");

describe("ui-icon-padded-label-large-size", () => {
  test("ui-icon-padded-label-large-size", () => {
    expect(source).toContain("shownLabel");
    expect(source).toContain("Icon");
  });
});

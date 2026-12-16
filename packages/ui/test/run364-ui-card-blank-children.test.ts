import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";
const source = readFileSync(new URL("../src/components/Card.tsx", import.meta.url), "utf8");

describe("ui-card-blank-children", () => {
  test("ui-card-blank-children", () => {
    expect(source).toContain("children.trim()");
    expect(source).toContain("Card");
  });
});

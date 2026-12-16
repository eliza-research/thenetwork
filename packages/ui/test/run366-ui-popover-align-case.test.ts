import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";
const source = readFileSync(new URL("../src/components/Popover.tsx", import.meta.url), "utf8");

describe("ui-popover-align-case", () => {
  test("ui-popover-align-case", () => {
    expect(source).toContain("shownAlign");
    expect(source).toContain("Popover");
  });
});

import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";
const source = readFileSync(new URL("../src/components/EmptyState.tsx", import.meta.url), "utf8");

describe("ui-emptystate-blank-icon", () => {
  test("ui-emptystate-blank-icon", () => {
    expect(source).toContain("shownIcon");
    expect(source).toContain("EmptyState");
  });
});

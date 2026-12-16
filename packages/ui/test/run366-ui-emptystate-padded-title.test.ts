import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";
const source = readFileSync(new URL("../src/components/EmptyState.tsx", import.meta.url), "utf8");

describe("ui-emptystate-padded-title", () => {
  test("ui-emptystate-padded-title", () => {
    expect(source).toContain("title.trim()");
    expect(source).toContain("EmptyState");
  });
});

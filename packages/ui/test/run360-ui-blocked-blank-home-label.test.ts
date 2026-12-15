import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

const source = readFileSync(new URL("../src/components/BlockedStep.tsx", import.meta.url), "utf8");

describe("ui-blocked-blank-home-label", () => {
  test("ui-blocked-blank-home-label", () => {
    expect(source).toContain("homeLabel.trim()");
    expect(source).toContain("BlockedStep");
  });
});

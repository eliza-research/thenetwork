import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";
const source = readFileSync(new URL("../src/components/BlockedStep.tsx", import.meta.url), "utf8");

describe("ui-blockedstep-blank-home-href", () => {
  test("ui-blockedstep-blank-home-href", () => {
    expect(source).toContain("homeHref.trim()");
    expect(source).toContain("BlockedStep");
  });
});

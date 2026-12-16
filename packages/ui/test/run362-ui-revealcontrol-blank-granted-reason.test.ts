import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";
const source = readFileSync(new URL("../src/components/console/RevealControl.tsx", import.meta.url), "utf8");

describe("ui-revealcontrol-blank-granted-reason", () => {
  test("ui-revealcontrol-blank-granted-reason", () => {
    { expect(source).toContain("grantedReason?.trim()"); }
    { expect(source).toContain("RevealControl"); }
  });
});

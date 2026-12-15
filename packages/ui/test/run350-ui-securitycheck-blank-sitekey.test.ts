import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("ui-securitycheck-blank-sitekey", () => {
  test("ui-securitycheck-blank-sitekey", () => {
    { const source = readFileSync(new URL("../src/components/SecurityCheck.tsx", import.meta.url), "utf8"); expect(source).toContain("siteKey.trim() ? mountTurnstile(element, siteKey.trim()"); }
    { expect(source).toContain("SecurityCheck"); }
  });
});

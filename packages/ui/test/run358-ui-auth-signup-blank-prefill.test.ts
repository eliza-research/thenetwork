import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("ui-auth-signup-blank-prefill", () => {
  test("ui-auth-signup-blank-prefill", () => {
    { const source = readFileSync(new URL("../src/components/AuthSignupView.tsx", import.meta.url), "utf8"); expect(source).toContain("const prefilled = !!prefilledName;"); }
    { expect(source).toContain("signupConsentStartsTicked"); }
  });
});

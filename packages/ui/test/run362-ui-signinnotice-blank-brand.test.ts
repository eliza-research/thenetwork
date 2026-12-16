import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";
const source = readFileSync(new URL("../src/components/console/SignInNotice.tsx", import.meta.url), "utf8");

describe("ui-signinnotice-blank-brand", () => {
  test("ui-signinnotice-blank-brand", () => {
    { expect(source).toContain("brand.trim()"); }
    { expect(source).toContain("SignInNotice"); }
  });
});

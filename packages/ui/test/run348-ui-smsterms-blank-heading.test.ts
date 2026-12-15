import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("ui-smsterms-blank-heading", () => {
  test("ui-smsterms-blank-heading", () => {
    { const source = readFileSync(new URL("../src/components/SmsTerms.tsx", import.meta.url), "utf8"); expect(source).toContain("\"Text messaging\""); }
    { expect(source).toContain("SmsTerms"); }
  });
});

import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("core-consent-proof-person-uuid-v7", () => {
  test("core-consent-proof-person-uuid-v7", () => {
    const source = readFileSync(new URL("../src/svc/learning-consent-context.ts", import.meta.url), "utf8");
    expect(source).toContain("[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(v.personId)");
    expect(source).toContain("parseLearningConsentContextProof");
    expect(source).toContain("[89ab]");
  });
});

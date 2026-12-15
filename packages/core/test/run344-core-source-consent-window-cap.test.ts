import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("core-source-consent-window-cap", () => {
  test("core-source-consent-window-cap", () => {
    { const source = readFileSync(new URL("../src/svc/profile-review-source.ts", import.meta.url), "utf8"); expect(source).toContain("31 * 86_400_000"); }
    { expect(source).toContain("parseProfileReviewSourceRequest"); }
  });
});

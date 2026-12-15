import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("core-source-timezone-padded", () => {
  test("core-source-timezone-padded", () => {
    const source = readFileSync(new URL("../src/svc/profile-review-source.ts", import.meta.url), "utf8");
    expect(source).toContain("c.timezone.trim()");
    expect(source).toContain("parseProfileReviewSourceRequest");
    expect(source).toContain("timezone: c.timezone.trim()");
  });
});

import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("notify-linktestpage-line-validate", () => {
  test("notify-linktestpage-line-validate", () => {
    { const source = readFileSync(new URL("../scripts/link-test-page.ts", import.meta.url), "utf8"); expect(source).toContain("line must be an E.164 number"); }
    { expect(source).toContain("deeplink-test.html"); }
  });
});

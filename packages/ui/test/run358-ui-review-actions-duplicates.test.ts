import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";

describe("ui-review-actions-duplicates", () => {
  test("ui-review-actions-duplicates", () => {
    { const source = readFileSync(new URL("../src/components/console/ReviewCard.tsx", import.meta.url), "utf8"); expect(source).toContain("shownAlternates"); }
    { expect(source).toContain("ReviewActions"); }
  });
});

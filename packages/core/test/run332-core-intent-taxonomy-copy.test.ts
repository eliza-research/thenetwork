import { describe, expect, test } from "vitest";
import { getIntentTaxonomy } from "../src/analytics/intent-taxonomy.ts";

describe("core-intent-taxonomy-copy", () => {
  test("core-intent-taxonomy-copy", () => {
    const entry = getIntentTaxonomy("money_work")!; (entry.keywords as string[]).push("zzz-not-a-keyword"); (entry.compatibleApps as string[]).push("slop"); expect(getIntentTaxonomy("money_work")!.keywords).not.toContain("zzz-not-a-keyword"); expect(getIntentTaxonomy("money_work")!.compatibleApps).not.toContain("slop");
    expect(getIntentTaxonomy("money_work")!.label).toBe("Money & Work"); expect(getIntentTaxonomy("nope")).toBeUndefined();
  });
});

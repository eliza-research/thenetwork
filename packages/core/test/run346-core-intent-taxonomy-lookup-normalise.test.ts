import { describe, expect, test } from "vitest";
import { getIntentTaxonomy, isKnownDesireLane } from "../src/analytics/intent-taxonomy.ts";

describe("core-intent-taxonomy-lookup-normalise", () => {
  test("core-intent-taxonomy-lookup-normalise", () => {
    { expect(getIntentTaxonomy(" Money_Work ")?.id).toBe("money_work"); expect(isKnownDesireLane("MONEY_WORK")).toBe(true); }
    { expect(getIntentTaxonomy("money_work")?.id).toBe("money_work"); expect(isKnownDesireLane("nope")).toBe(false); }
  });
});

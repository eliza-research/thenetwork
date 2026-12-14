import { describe, expect, test } from "vitest";
import { isAnonymizedCohortId, sanitizeCohortId } from "../service/cost.ts";

describe("cohort id phone spellings", () => {
  test("a phone number in another spelling is not an anonymized cohort", () => {
    for (const value of ["+1/212/555/0199", "+1_212_555_0199", "＋１２１２５５５０１９９", "212·555·0199", "+1—212—555—0199"]) {
      expect(isAnonymizedCohortId(value)).toBe(false);
      expect(sanitizeCohortId(value)).toBe("unassigned");
    }
  });

  test("ordinary cohort labels still pass", () => {
    expect(isAnonymizedCohortId("nyc_adult_w1")).toBe(true);
    expect(sanitizeCohortId("SF_Paid_W2")).toBe("sf_paid_w2");
    expect(isAnonymizedCohortId("alice@example.com")).toBe(false);
  });
});

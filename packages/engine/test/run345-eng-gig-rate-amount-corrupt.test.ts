import { describe, expect, test } from "vitest";
import { gigRateAmount } from "../src/packs/business/copy.ts";

describe("eng-gig-rate-amount-corrupt", () => {
  test("eng-gig-rate-amount-corrupt", () => {
    expect(gigRateAmount(Number.NaN)).toBe("rate posted");
    expect(gigRateAmount(-500)).toBe("rate posted");
    expect(gigRateAmount(5000)).toBe("$50");
    expect(gigRateAmount(3000, 5000)).toBe("$30-$50");
  });
});

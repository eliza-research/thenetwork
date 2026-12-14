import { describe, expect, test } from "vitest";
import { gigRateAmount } from "../src/packs/business/copy.ts";

describe("eng-gig-rate-amount-invalid", () => {
  test("eng-gig-rate-amount-invalid", () => {
    expect(gigRateAmount(Number.NaN, 2500)).toBe("$0-$25"); expect(gigRateAmount(-500)).toBe("$0"); expect(gigRateAmount(1234.6)).toBe("$12.35");
    expect(gigRateAmount(2000, 3000)).toBe("$20-$30");
  });
});

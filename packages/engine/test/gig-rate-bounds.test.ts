import { describe, expect, test } from "vitest";
import { gigRateAmount } from "../src/packs/business/copy.ts";
describe("gigRateAmount bounds", () => {
  test("reversed, negative and non-finite rates render sanely", () => {
    expect(gigRateAmount(10000, 5000)).toBe("$100");
    expect(gigRateAmount(Number.NaN)).toBe("$0");
    expect(gigRateAmount(-500)).toBe("$0");
    expect(gigRateAmount(5000, 10000)).toBe("$50-$100");
  });
});

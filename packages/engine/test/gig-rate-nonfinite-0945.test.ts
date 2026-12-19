import { describe, expect, test } from "vitest";
import { gigRateAmount } from "../src/packs/career/copy.ts";

describe("gigRateAmount malformed rates", () => {
  test("a non-finite or negative rate reads as rate posted", () => {
    expect(gigRateAmount(Number.NaN)).toBe("rate posted");
    expect(gigRateAmount(Number.POSITIVE_INFINITY)).toBe("rate posted");
    expect(gigRateAmount(-500)).toBe("rate posted");
  });

  test("a non-finite upper bound keeps the stated amount", () => {
    expect(gigRateAmount(2500, Number.NaN)).toBe("$25");
    expect(gigRateAmount(2500, Number.POSITIVE_INFINITY)).toBe("$25");
  });

  test("valid amounts format as before", () => {
    expect(gigRateAmount(2500, 5000)).toBe("$25-$50");
    expect(gigRateAmount(1050)).toBe("$10.5");
    expect(gigRateAmount(0)).toBe("$0");
  });
});

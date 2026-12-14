import { describe, expect, test } from "vitest";
import { gigRateAmount } from "../src/packs/business/copy.ts";

describe("business-gigrate-inverted", () => {
  test("business-gigrate-inverted", () => {
    expect(gigRateAmount(5000, 3000)).toBe("$30-$50");
    expect(gigRateAmount(5000)).toBe("$50");
  });
});

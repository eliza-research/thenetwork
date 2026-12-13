import { describe, expect, test } from "vitest";
import { gigRateAmount } from "../src/packs/business/copy.ts";

describe("gigRateAmount invalid cents", () => {
  test("non-finite, negative and reversed rates render cleanly", () => {
    expect(gigRateAmount(Number.NaN)).toBe("$0");
    expect(gigRateAmount(-500)).toBe("$0");
    expect(gigRateAmount(5000, 2000)).toBe("$20-$50");
    expect(gigRateAmount(2550)).toBe("$25.5");
  });
});

import { describe, expect, it } from "vitest";
import { meanInterval } from "../src/paired.ts";

describe("meanInterval with no values", () => {
  it("reports an unknown mean instead of zero", () => {
    expect(meanInterval([])).toBe("- per seed (95% CI - to -, n 0 seeds)");
  });

  it("uses the singular unit for one value and is unchanged for several", () => {
    expect(meanInterval([5])).toBe("5 per seed (95% CI - to -, n 1 seed)");
    expect(meanInterval([2, 4])).toBe("3 per seed (95% CI -9.71 to 15.71, n 2 seeds)");
    expect(meanInterval([1, 2, 3, 4])).toBe("2.5 per seed (95% CI 0.45 to 4.55, n 4 seeds)");
  });
});

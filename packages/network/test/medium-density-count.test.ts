import { describe, expect, test } from "vitest";
import { formatMediumDensityChoice } from "../src/copy.ts";

describe("formatMediumDensityChoice member count", () => {
  test("a whole positive count is printed as given", () => {
    expect(formatMediumDensityChoice("dinner", "Saturday", { networkCount: 5 }))
      .toContain("5 vetted members");
  });

  test("a NaN, fractional, negative or infinite count falls back to the default", () => {
    for (const networkCount of [NaN, 2.5, -2, Infinity]) {
      const text = formatMediumDensityChoice("dinner", "Saturday", { networkCount });
      expect(text).toContain("3 vetted members");
      expect(text).not.toMatch(/NaN|Infinity|2\.5|-2/);
    }
  });
});

import { describe, expect, test } from "vitest";
import { formatMediumDensityChoice } from "../src/copy.ts";

describe("net-medium-density-count-sanitise", () => {
  test("net-medium-density-count-sanitise", () => {
    expect(formatMediumDensityChoice("coffee", "Saturday", { networkCount: Number.NaN })).toContain("3 vetted members"); expect(formatMediumDensityChoice("coffee", "Saturday", { networkCount: 1 })).toContain("2 vetted members"); expect(formatMediumDensityChoice("coffee", "Saturday", { networkCount: 4.9 })).toContain("4 vetted members");
    expect(formatMediumDensityChoice("coffee", "Saturday", { networkCount: 4 })).toContain("4 vetted members");
  });
});

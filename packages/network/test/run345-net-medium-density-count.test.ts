import { describe, expect, test } from "vitest";
import { formatMediumDensityChoice } from "../src/copy.ts";

describe("net-medium-density-count", () => {
  test("net-medium-density-count", () => {
    expect(formatMediumDensityChoice("chess", "Saturday", { networkCount: Number.NaN })).toContain("3 vetted members");
    expect(formatMediumDensityChoice("chess", "Saturday", { networkCount: 0 })).toContain("3 vetted members");
    expect(formatMediumDensityChoice("chess", "Saturday", { networkCount: 5 })).toContain("5 vetted members");
  });
});

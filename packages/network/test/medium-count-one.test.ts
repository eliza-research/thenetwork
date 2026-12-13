import { describe, expect, test } from "vitest";
import { formatMediumDensityChoice } from "../src/copy.ts";

describe("formatMediumDensityChoice singular count", () => {
  test("one member is singular, more are plural", () => {
    expect(formatMediumDensityChoice("chess", "Saturday", { networkCount: 1 })).toContain("we have 1 vetted member ready");
    expect(formatMediumDensityChoice("chess", "Saturday", { networkCount: 3 })).toContain("we have 3 vetted members ready");
  });
});

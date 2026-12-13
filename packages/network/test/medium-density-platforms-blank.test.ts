import { describe, expect, test } from "vitest";
import { formatMediumDensityChoice } from "../src/copy.ts";

describe("formatMediumDensityChoice blank platforms", () => {
  test("whitespace platforms falls back", () => {
    expect(formatMediumDensityChoice("coffee", "Saturday", { platforms: "  " })).toContain("screened Luma/Meetup spots");
    expect(formatMediumDensityChoice("coffee", "Saturday", { platforms: "Partiful" })).toContain("screened Partiful spots");
  });
});

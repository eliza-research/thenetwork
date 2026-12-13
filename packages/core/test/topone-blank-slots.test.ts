import { describe, expect, it } from "vitest";
import { formatTopOneVenueSuggestion } from "../src/smsCopy.ts";

describe("formatTopOneVenueSuggestion blank slots", () => {
  it("blank venue/area/when fall back instead of printing empty slots", () => {
    expect(formatTopOneVenueSuggestion("  ", " ", "  "))
      .toContain("Top pick for soon: a public spot in your area.");
  });
  it("controls: real values are unchanged", () => {
    expect(formatTopOneVenueSuggestion("Cafe", "SoHo", "Friday"))
      .toContain("Top pick for Friday: Cafe in SoHo.");
  });
});

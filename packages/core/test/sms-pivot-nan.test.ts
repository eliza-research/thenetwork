import { describe, expect, it } from "vitest";
import { formatTopOneVenueSuggestion } from "../src/smsCopy.ts";

describe("formatTopOneVenueSuggestion pivot", () => {
  it("reads NaN as the first pick", () => {
    expect(formatTopOneVenueSuggestion("Cafe", "Greenpoint", "Saturday", { pivot: Number.NaN })).toContain("Top pick");
    expect(formatTopOneVenueSuggestion("Cafe", "Greenpoint", "Saturday", { pivot: 1 })).toContain("Fair call");
  });
});

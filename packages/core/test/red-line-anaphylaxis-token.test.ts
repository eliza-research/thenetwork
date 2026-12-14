import { describe, expect, it } from "vitest";
import { extractMemberRedLines } from "../src/redLines.ts";

describe("extractMemberRedLines anaphylaxis token", () => {
  it("reads an anaphylaxis facet tag as a severe-allergen red line", () => {
    expect(extractMemberRedLines([{ tags: ["anaphylaxis"], value: "" }]).severeAllergen).toBe(true);
  });

  it("reads a saved anaphylaxis red line and namespaced form", () => {
    expect(extractMemberRedLines([], ["anaphylaxis"]).severeAllergen).toBe(true);
    expect(extractMemberRedLines([], ["diet:anaphylaxis"]).severeAllergen).toBe(true);
  });

  it("keeps negated and unrelated tokens from setting the red line", () => {
    expect(extractMemberRedLines([], ["not:anaphylaxis"]).severeAllergen).toBe(false);
    expect(extractMemberRedLines([{ tags: ["book_club"], value: "" }]).hasVenueRedLines).toBe(false);
  });
});

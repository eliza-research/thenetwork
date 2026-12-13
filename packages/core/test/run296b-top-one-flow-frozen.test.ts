import { describe, expect, test } from "vitest";
import { MAX_SUGGESTION_PIVOTS, TopOneSuggestionFlow, proposeTopOne } from "../src/venues.ts";

describe("top-one suggestion flow is frozen", () => {
  test("swapping the export does not change the pivot cap or bundled functions", () => {
    expect(Object.isFrozen(TopOneSuggestionFlow)).toBe(true);
    expect(() => { (TopOneSuggestionFlow as { maxPivots: number }).maxPivots = 99; }).toThrow();
    expect(() => { (TopOneSuggestionFlow as { proposeTopOne: unknown }).proposeTopOne = () => null; }).toThrow();
    expect(TopOneSuggestionFlow.maxPivots).toBe(MAX_SUGGESTION_PIVOTS);
    expect(TopOneSuggestionFlow.proposeTopOne).toBe(proposeTopOne);
  });
});

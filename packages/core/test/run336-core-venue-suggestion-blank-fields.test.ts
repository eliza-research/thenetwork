import { describe, expect, test } from "vitest";
import { formatTopOneVenueSuggestion } from "../src/smsCopy.ts";

describe("core-venue-suggestion-blank-fields", () => {
  test("core-venue-suggestion-blank-fields", () => {
    const text = formatTopOneVenueSuggestion("", " ", ""); expect(text).toContain("a public spot"); expect(text).not.toContain("at  in"); expect(text).not.toContain("for .");
    expect(formatTopOneVenueSuggestion("Cafe", "Mission", "Saturday")).toContain("Cafe in Mission for Saturday");
  });
});

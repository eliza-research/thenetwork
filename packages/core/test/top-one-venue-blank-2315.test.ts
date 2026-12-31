import { describe, expect, test } from "vitest";
import { formatTopOneVenueSuggestion } from "../src/smsCopy.ts";

describe("formatTopOneVenueSuggestion with blank fields", () => {
  test("no venue, area or time still reads as a complete pick", () => {
    expect(formatTopOneVenueSuggestion("", "", "")).toBe(
      "Top pick: a public spot. Works for you, or want to swap the spot?",
    );
    expect(formatTopOneVenueSuggestion("Blue Bottle", "", "Saturday")).toBe(
      "Top pick for Saturday: Blue Bottle. Works for you, or want to swap the spot?",
    );
  });

  test("a partner pick and a full pick read as before", () => {
    expect(formatTopOneVenueSuggestion("Blue Bottle", "", "", { partner: "Maya" })).toBe(
      "You're both in: meet Maya at Blue Bottle. Works for you, or want to swap the spot or vibe?",
    );
    expect(formatTopOneVenueSuggestion("Blue Bottle", "Fort Greene", "Saturday")).toBe(
      "Top pick for Saturday: Blue Bottle in Fort Greene. Works for you, or want to swap the spot?",
    );
  });
});

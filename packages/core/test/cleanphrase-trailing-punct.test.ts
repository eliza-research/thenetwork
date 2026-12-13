import { describe, expect, test } from "vitest";
import { cleanPhrase, formatTopOneVenueSuggestion } from "../src/smsCopy.ts";

describe("cleanPhrase trailing punctuation", () => {
  test("a venue ending in ! or . reads cleanly inside the template", () => {
    expect(cleanPhrase("Joe's!")).toBe("Joe's");
    expect(cleanPhrase("Joe's.")).toBe("Joe's");
    expect(formatTopOneVenueSuggestion("Joe's!", "SoHo", "Saturday")).toContain("at Joe's in SoHo");
    expect(cleanPhrase("trail_running")).toBe("trail running");
  });
});

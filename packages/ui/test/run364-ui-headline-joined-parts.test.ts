import { describe, expect, test } from "vitest";
import { headlineParts } from "../src/components/Headline.tsx";

describe("ui-headline-joined-parts", () => {
  test("ui-headline-joined-parts", () => {
    expect(headlineParts("Hello", "world", "again")).toEqual({ lead: "Hello", mark: "world", tail: "again", spaceBeforeMark: true, spaceBeforeTail: true });
    expect(headlineParts("Hello", "world", "!")).toEqual({ lead: "Hello", mark: "world", tail: "!", spaceBeforeMark: true, spaceBeforeTail: false });
    expect(headlineParts("Hello", "world", ", friend")).toEqual({ lead: "Hello", mark: "world", tail: ", friend", spaceBeforeMark: true, spaceBeforeTail: false });
    expect(headlineParts(" Hello ", "  ", " world ")).toEqual({ lead: "Hello", mark: "", tail: "world", spaceBeforeMark: false, spaceBeforeTail: true });
    expect(headlineParts("Hello", "\"world\"", "again").spaceBeforeMark).toBe(true);
    expect(headlineParts("Hello", "\u{1F680}launch", "again").spaceBeforeMark).toBe(true);
    expect(headlineParts("Hello", "world", "'s").spaceBeforeTail).toBe(false);
    expect(headlineParts("Hello", "'world'", "again").spaceBeforeMark).toBe(true);
    expect(headlineParts("Hello", "[world]", "again").spaceBeforeMark).toBe(true);
  });
});

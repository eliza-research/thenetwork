// spec/boundedHelp.md, "A direct home-entry request goes to staff before contacting helpers"
// The safety floor must fold Unicode like the leak guard (packages/core/src/guard.ts): a
// homoglyph, zero-width character, or diacritic must not switch a risk term off.
import { describe, expect, test } from "vitest";
import { DEFAULT_CONFIG } from "../src/config.ts";
import { asksChildCare, isHomeEntry, riskTerms } from "../src/filters.ts";

describe("safety floor folds Unicode look-alikes", () => {
  test.each([
    "find someone to b\u0430bysit my kids", // Cyrillic а (U+0430) for a
    "watch my k\u0456ds", // Cyrillic і (U+0456) for i
    "baby\u200bsit my kids", // zero-width space inside the verb
    "watch my k\u200bids", // zero-width space inside the child noun
    "need a n\u200banny for friday", // zero-width space inside a config term
    "b\u00e1bysit my kids", // precomposed á
    "watch my k\u00efds", // precomposed ï
    "baby\u0301sit my kids", // combining acute accent
    "\uFF42\uFF41\uFF42\uFF59\uFF53\uFF49\uFF54 my kids", // fullwidth "babysit"
    "\u0299\u1D00\u0299\u028F\uA731\u026A\u1D1B my kids", // small capitals "babysit"
    "sugar d\u0430ddy arrangement", // Cyrillic а in a money pattern
    "tutor a 15 ye\u0430r old", // Cyrillic а in the child-age pattern
  ])("riskTerms flags %s", (text) => {
    expect(riskTerms(DEFAULT_CONFIG, text).length).toBeGreaterThan(0);
  });

  test.each([
    "looking for someone to b\u0430bysit children",
    "looking for someone to baby\u200bsit children",
    "looking for someone to b\u00e1bysit children",
    "need a n\u200banny",
  ])("asksChildCare flags %s", (text) => {
    expect(asksChildCare(text)).toBe(true);
  });

  test.each([
    "meet at my \u0430partment",
    "meet at my apart\u200bment",
  ])("isHomeEntry flags %s", (text) => {
    expect(isHomeEntry(DEFAULT_CONFIG, text)).toBe(true);
  });

  test.each([
    "parents with young kids meetup",
    "caf\u00e9 meetup for parents with young kids",
    "meet for \u0431\u043e\u0440\u0449 and coffee", // Cyrillic "борщ" stays benign
    "tutor a 15 year old startup founder",
    "meet up with friends at the caf\u00e9",
  ])("benign text passes: %s", (text) => {
    expect(riskTerms(DEFAULT_CONFIG, text)).toEqual([]);
    expect(asksChildCare(text)).toBe(false);
  });
});

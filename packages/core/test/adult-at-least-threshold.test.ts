import { describe, expect, test } from "vitest";
import { parseAdult18PlusAnswer } from "../src/externalEvents.ts";

describe("parseAdult18PlusAnswer threshold phrasings", () => {
  test("an at-least / minimum / no-younger-than threshold at or above 18 confirms an adult", () => {
    for (const s of [
      "at least 18",
      "at least 21 years old",
      "I am at least 18",
      "I'm at least 18 years old",
      "yes, at least 18",
      "minimum 18",
      "minimum of 18 years old",
      "no younger than 18",
      "not younger than 21",
      "aged 18 or older",
      "18 years or older",
    ]) {
      expect(parseAdult18PlusAnswer(s, { nowYear: 2026 }), s).toBe(true);
    }
  });

  test("a threshold below 18, or a count of other people, does not confirm an adult", () => {
    for (const s of ["at least 17", "minimum 16", "no younger than 17", "at least 18 people are coming", "at least 18 guests", "no", "not 18", "nope"]) {
      expect(parseAdult18PlusAnswer(s, { nowYear: 2026 }), s).toBe(false);
    }
  });
});

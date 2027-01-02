import { describe, expect, it } from "vitest";
import { parseAdult18PlusAnswer } from "../src/externalEvents.ts";

describe("parseAdult18PlusAnswer birth-year forms", () => {
  it("rejects a stated minor birth year in common forms after yes", () => {
    for (const answer of [
      "yes, born: 2010",
      "yes, born June 2010",
      "yes, born June 5, 2010",
      "yes, born June 5th, 2010",
      "yes, born 5th June 2010",
      "yes, my birth year is 2010",
      "yes, year of birth: 2010",
      "yes, born-2010",
    ]) {
      expect(parseAdult18PlusAnswer(answer, { nowYear: 2026 }), answer).toBe(false);
    }
  });

  it("accepts the same forms for an adult birth year", () => {
    for (const answer of [
      "born: 1990",
      "born June 1990",
      "born June 5, 1990",
      "born June 5th, 1990",
      "born 5th June 1990",
      "my birth year is 1990",
      "year of birth: 1990",
      "born-1990",
    ]) {
      expect(parseAdult18PlusAnswer(answer, { nowYear: 2026 }), answer).toBe(true);
    }
  });

  it("keeps a non-birth year after yes accepted", () => {
    expect(parseAdult18PlusAnswer("yes, event in 2026", { nowYear: 2026 })).toBe(true);
    expect(parseAdult18PlusAnswer("yes, born in 2010", { nowYear: 2026 })).toBe(false);
  });
});

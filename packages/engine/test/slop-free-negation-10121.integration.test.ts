import { describe, expect, it } from "vitest";
import { extractSlopProfile } from "../src/packs/dating/extract.ts";

// Issue #10121: refused free times were recorded as availability. Negation
// (not/no/never/without), unavailable, can't-do and don't-work phrasings must
// remove their slots instead of counting as free, including bare corrections
// that carry no positive cue.

const free = (...texts: string[]): string[] =>
  extractSlopProfile(texts.map((text) => ({ text, asked: "free" as const })))
    .free.map((f) => f.value)
    .sort();

const WEEKEND = ["sat_day", "sat_eve", "sun_day", "sun_eve"];

describe("free-time negation (issue #10121)", () => {
  it.each([
    "I'm never free Fridays",
    "I'm never available weekends",
    "Fridays don't work for me",
    "I'm not free Saturdays",
    "I'm not available Fridays",
    "I have no free time Saturdays",
    "Saturdays without free time",
    "I'm unavailable Fridays",
    "Fridays are unavailable",
    "I can't do Fridays",
  ])("records no availability for %s", (text) => {
    expect(free(text)).toEqual([]);
  });

  it("keeps positive segments beside a refused segment", () => {
    expect(free("I'm free weekends, never Fridays")).toEqual(WEEKEND);
    expect(free("I'm free weekends, Fridays don't work for me")).toEqual(WEEKEND);
    expect(free("I'm free weekends, not Sundays")).toEqual(["sat_day", "sat_eve"]);
    expect(free("Saturdays, not Sundays")).toEqual(["sat_day", "sat_eve"]);
    expect(free("Saturdays not Sundays")).toEqual(["sat_day", "sat_eve"]);
  });

  it("does not let a leading no or a without-condition cancel free time", () => {
    expect(free("No, I'm free Fridays")).toEqual(["fri_eve"]);
    expect(free("I'm free weekends without kids")).toEqual(WEEKEND);
  });

  it("keeps day/day-part pairing across positive comma segments", () => {
    expect(free("I'm free evenings, Saturday and Sunday")).toEqual(["sat_eve", "sun_eve"]);
  });

  it.each([
    "not available Fridays",
    "never free",
    "Fridays don't work for me",
    "I can't do Fridays anymore",
  ])("retracts Friday on the correction %s", (correction) => {
    expect(free("I'm free Fridays", correction)).toEqual([]);
  });

  it("retracts only the refused day from a recorded weekend", () => {
    expect(free("I'm free weekends", "not available Sundays")).toEqual(["sat_day", "sat_eve"]);
  });
});

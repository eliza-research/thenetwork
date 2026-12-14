import { describe, expect, test } from "vitest";
import { validateUnderstood } from "../src/extract.ts";

describe("validateUnderstood work/exchange enum spellings", () => {
  test("reads case, padding, and separator respellings like the exact values", () => {
    const understood = validateUnderstood({
      work: { mode: "Jobs", side: " Seeking ", role: "Technical", commitment: "full-time", stage: "Launched" },
      exchange: { side: "Offering", category: "community adult" },
    });
    expect(understood.work).toEqual({
      mode: "jobs", side: "seeking", role: "technical", commitment: "full_time", stage: "launched",
    });
    expect(understood.exchange).toEqual({ side: "offering", category: "community_adult" });
  });

  test("reads the nights-and-weekends respelling through the existing alias", () => {
    expect(validateUnderstood({ work: { commitment: "Nights and Weekends" } }).work)
      .toEqual({ commitment: "nights_and_weekends" });
    expect(validateUnderstood({ work: { mode: "cofounder", side: "both" } }).work)
      .toEqual({ mode: "cofounder", side: "both" });
  });

  test("a different value still throws instead of being guessed", () => {
    expect(() => validateUnderstood({ work: { mode: "job" } })).toThrow("bad_work_mode");
    expect(() => validateUnderstood({ work: { side: "seek" } })).toThrow("bad_work_side");
    expect(() => validateUnderstood({ work: { commitment: "part-time" } })).toThrow("bad_work_commitment");
    expect(() => validateUnderstood({ exchange: { category: "housingg" } })).toThrow("bad_exchange_category");
  });
});

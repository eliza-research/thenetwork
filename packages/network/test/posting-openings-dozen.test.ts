import { describe, expect, test } from "vitest";
import { MAX_OPENINGS, parsePosting, readPostingText } from "../src/jobs.ts";

describe("posting openings stated as a dozen", () => {
  test("reads a dozen and half a dozen openings whole", () => {
    expect(parsePosting("We're hiring a data analyst, a dozen openings, $90k-$120k, remote").openings).toBe(12);
    expect(parsePosting("We're hiring a data analyst, half a dozen openings, $90k-$120k, remote").openings).toBe(6);
    expect(parsePosting("We're hiring a dozen data analysts, $90k-$120k, remote")).toMatchObject({ openings: 12, title: "data analysts" });
    expect(parsePosting("We're hiring half a dozen data analysts, $90k-$120k, remote")).toMatchObject({ openings: 6, title: "data analysts" });
  });

  test.each([
    ["half dozen", 6], ["half-dozen", 6], ["one dozen", 12], ["2 dozen", 24], ["two dozen", 24], ["five dozen", 60], ["1.5 dozen", 18], ["two and a half dozen", 30],
  ] as const)("keeps %s whole in the title, label and correction", (words, openings) => {
    const post = "We're hiring " + words + " designers, $90k-$120k, remote";
    expect(parsePosting(post)).toMatchObject({ title: "designers", openings, mode: "remote" });
    expect(parsePosting("Hiring designers, " + words + " openings").openings).toBe(openings);
    const draft = { title: "designers", payMin: 90, payMax: 120, mode: "remote", asked: "openings" } as const;
    const corrected = readPostingText(words, { postings: [], newId: "job-1", storedPosting: () => undefined, draft });
    expect(corrected).toMatchObject({ draft: { openings } });
    expect(corrected?.ready).toBe(openings <= MAX_OPENINGS);
  });

  test("a dozen and a half reads as eighteen, like one and a half dozen", () => {
    expect(parsePosting("Hiring designers, a dozen and a half openings").openings).toBe(18);
    expect(parsePosting("Hiring designers, two dozen and a half openings").openings).toBe(30);
    expect(parsePosting("Hiring designers, half a dozen and a half openings").openings).toBe(12);
    expect(parsePosting("Hiring designers, a couple dozen and a half openings").openings).toBe(30);
  });

  test("a malformed dozen count cannot become twelve openings", () => {
    for (const amount of ["-2 dozen", "2-3 dozen", "1.2 dozen"]) {
      expect(parsePosting("Hiring designers, " + amount + " openings").openings).toBe(0);
    }
  });

  test("a couple dozen reads whole and an unsupported quantifier invents no count", () => {
    expect(parsePosting("Hiring designers, a couple dozen openings").openings).toBe(24);
    expect(parsePosting("We're hiring a couple dozen designers, $90k-$120k, remote")).toMatchObject({ openings: 24, title: "designers" });
    expect(parsePosting("Hiring designers, several dozen openings").openings).toBeUndefined();
    expect(parsePosting("Hiring designers, a few dozen openings").openings).toBeUndefined();
  });

  test("digit and spelled opening controls are unchanged", () => {
    expect(parsePosting("We're hiring a data analyst, 2 openings, $90k-$120k, remote").openings).toBe(2);
    expect(parsePosting("We're hiring two data analysts, $90k-$120k, remote")).toMatchObject({ openings: 2, title: "data analysts" });
  });
});

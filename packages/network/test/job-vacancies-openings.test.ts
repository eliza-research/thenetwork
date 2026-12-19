import { describe, expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

describe("vacancies opening count", () => {
  test("reads a stated vacancies count like an openings count", () => {
    for (const text of [
      "We're hiring a data analyst, 2 vacancies, $90k-$120k, remote",
      "We're hiring a data analyst, two vacancies, $90k-$120k, remote",
    ]) {
      expect(parsePosting(text)).toMatchObject({ title: "data analyst", openings: 2, payMin: 90, payMax: 120, mode: "remote" });
    }
  });

  test("a refused vacancies count stays unread, like a refused openings count", () => {
    expect(parsePosting("We're hiring a data analyst, not 2 vacancies, $90k-$120k, remote").openings).toBeUndefined();
    expect(parsePosting("We're hiring a data analyst, no vacancies, $90k-$120k, remote").openings).toBe(0);
  });
});

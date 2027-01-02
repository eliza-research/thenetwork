import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

test("an openings count named after its label is read", () => {
  expect(parsePosting("We're hiring a data analyst, openings: 2, $90k-$120k, remote").openings).toBe(2);
  expect(parsePosting("We're hiring a data analyst, number of openings: 3, $90k-$120k, remote").openings).toBe(3);
  expect(parsePosting("We're hiring a data analyst, positions: 2, $90k-$120k, remote").openings).toBe(2);
  expect(parsePosting("We're hiring a data analyst, openings: two, $90k-$120k, remote").openings).toBe(2);
});

test("a range after the label is left unread and a refused label-first count is skipped", () => {
  expect(parsePosting("We're hiring a data analyst, openings: 2-3, $90k-$120k, remote").openings).toBeUndefined();
  expect(parsePosting("We're hiring a data analyst, openings: 2–3, $90k-$120k, remote").openings).toBeUndefined();
  expect(parsePosting("We're hiring a data analyst, not openings: 2, openings: 3, $90k-$120k, remote").openings).toBe(3);
});

test("the count-before-label form and no count are unchanged", () => {
  expect(parsePosting("We're hiring a data analyst, 2 openings, $90k-$120k, remote").openings).toBe(2);
  expect(parsePosting("We're hiring a data analyst, $90k-$120k, remote").openings).toBeUndefined();
});

import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const base = "We're hiring a data analyst, $90k-$120k, remote, ";

test("a label-first opening count reads as openings", () => {
  expect(parsePosting(base + "openings: 2").openings).toBe(2);
  expect(parsePosting(base + "headcount: 3").openings).toBe(3);
  expect(parsePosting(base + "positions: 2").openings).toBe(2);
  expect(parsePosting(base + "openings: two").openings).toBe(2);
  expect(parsePosting(base + "openings = 4").openings).toBe(4);
});

test("existing opening forms are unchanged", () => {
  expect(parsePosting(base + "2 openings").openings).toBe(2);
  expect(parsePosting("We're hiring 2 data analysts, $90k-$120k, remote").openings).toBe(2);
  expect(parsePosting("We're hiring a data analyst, $90k-$120k, remote").openings).toBeUndefined();
});

test("a loose label does not override or invent an opening count", () => {
  expect(parsePosting(base + "Role: 2 days a week in office, 3 openings").openings).toBe(3);
  expect(parsePosting(base + "Position: 3 days onsite").openings).toBeUndefined();
  expect(parsePosting(base + "Role: no degree needed").openings).toBeUndefined();
});

test("an openings range is not a single opening count", () => {
  expect(parsePosting(base + "openings: 2-3").openings).toBeUndefined();
  expect(parsePosting(base + "2-3 openings").openings).toBeUndefined();
  expect(parsePosting(base + "twenty-one openings").openings).toBe(21);
});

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

import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

test("a coordinated refused opening list saves none of its counts as openings", () => {
  expect(parsePosting("We're hiring a data analyst, not 2 or 3 openings, 1 opening, $90k-$120k, remote").openings).toBe(1);
  expect(parsePosting("We're hiring a data analyst, not 2 openings or 3 roles, 1 opening, $90k-$120k, remote").openings).toBe(1);
  expect(parsePosting("We're hiring a data analyst, not two or three openings, one opening, $90k-$120k, remote").openings).toBe(1);
});

test("stated opening counts are unchanged", () => {
  expect(parsePosting("We're hiring a data analyst, 2 openings, $90k-$120k, remote").openings).toBe(2);
  expect(parsePosting("We're hiring a data analyst, 2 openings or 3 roles, $90k-$120k, remote").openings).toBe(2);
  expect(parsePosting("We're hiring a data analyst, not 2 openings, 1 opening, $90k-$120k, remote").openings).toBe(1);
});

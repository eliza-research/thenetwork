import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const base = "We're hiring a data analyst, $90k-$120k, remote, ";

test("more and another openings read as the count they state", () => {
  expect(parsePosting(base + "2 more openings").openings).toBe(2);
  expect(parsePosting(base + "two more roles").openings).toBe(2);
  expect(parsePosting(base + "3 additional seats").openings).toBe(3);
  expect(parsePosting(base + "another opening").openings).toBe(1);
  expect(parsePosting(base + "an additional opening").openings).toBe(1);
});

test("existing counts and non-opening more are unchanged", () => {
  expect(parsePosting(base + "2 openings").openings).toBe(2);
  expect(parsePosting(base + "two openings").openings).toBe(2);
  expect(parsePosting(base + "must have 2 more years of experience").openings).toBeUndefined();
  expect(parsePosting(base + "more openings").openings).toBeUndefined();
});

import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

test("an opening count refused after it is named is not the posting openings", () => {
  expect(parsePosting("We're hiring a data analyst, $90k-$120k, remote, 2 openings is too many, 1 opening").openings).toBe(1);
  expect(parsePosting("We're hiring a data analyst, $90k-$120k, remote, 2 openings? No, 1 opening").openings).toBe(1);
  expect(parsePosting("We're hiring a data analyst, $90k-$120k, remote, 3 openings are too many, 2 openings").openings).toBe(2);
  expect(parsePosting("We're hiring a data analyst, $90k-$120k, remote, two openings is too many, one opening").openings).toBe(1);
});

test("a stated opening count is unchanged", () => {
  expect(parsePosting("We're hiring a data analyst, $90k-$120k, remote, 2 openings").openings).toBe(2);
  expect(parsePosting("We're hiring a data analyst, $90k-$120k, remote, 2 openings, no experience needed").openings).toBe(2);
  expect(parsePosting("We're hiring a data analyst, $90k-$120k, remote, not 2 openings, 1 opening").openings).toBe(1);
});

import { expect, test } from "vitest";
import { parseGigPosting } from "../src/gigs.ts";
import { parsePosting } from "../src/jobs.ts";

const base = "We're hiring a data analyst, $90k-$120k, remote, ";

test("a couple or pair of openings reads as two openings", () => {
  expect(parsePosting(base + "a couple openings").openings).toBe(2);
  expect(parsePosting(base + "couple of openings").openings).toBe(2);
  expect(parsePosting(base + "a pair of openings").openings).toBe(2);
  expect(parsePosting(base + "a couple of roles").openings).toBe(2);
  expect(parsePosting("We're hiring a couple of analysts, $90k-$120k, remote")).toMatchObject({ title: "analysts", openings: 2 });
  expect(parsePosting("We're hiring a pair of analysts, $90k-$120k, remote").openings).toBe(2);
});

test("a couple or pair of gig helpers reads as two slots", () => {
  expect(parseGigPosting("post a gig: need a couple of movers in Brooklyn, $50/hr")).toMatchObject({ slots: 2, title: "movers" });
  expect(parseGigPosting("post a gig: need a pair of movers in Brooklyn, $50/hr").slots).toBe(2);
  expect(parseGigPosting("post a gig: need a couple of photographers in Brooklyn, $50/hr").slots).toBe(2);
});

test("existing counts are unchanged", () => {
  expect(parsePosting(base + "two openings").openings).toBe(2);
  expect(parsePosting(base + "a dozen openings").openings).toBe(12);
  expect(parsePosting(base + "a couple dozen openings").openings).toBe(24);
  expect(parseGigPosting("post a gig: need two movers in Brooklyn, $50/hr").slots).toBe(2);
  expect(parseGigPosting("post a gig: need a dozen movers in Brooklyn, $50/hr").slots).toBe(12);
});

import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

test("a hybrid or onsite site named with its article is that area", () => {
  expect(parsePosting("We're hiring a data analyst, $90k-$120k, hybrid in the Bronx").area).toBe("bronx");
  expect(parsePosting("We're hiring a data analyst, $90k-$120k, on-site in the Bronx").area).toBe("bronx");
  expect(parsePosting("We're hiring a data analyst, $90k-$120k, job location: the Bronx, hybrid").area).toBe("bronx");
});

test("a site named as '<place> area' is that area", () => {
  expect(parsePosting("We're hiring a data analyst, $90k-$120k, hybrid in the Brooklyn area").area).toBe("brooklyn");
  expect(parsePosting("We're hiring a data analyst, $90k-$120k, hybrid in the Staten Island area").area).toBe("staten_island");
});

test("a plainly named site is unchanged", () => {
  expect(parsePosting("We're hiring a data analyst, $90k-$120k, hybrid in Bronx").area).toBe("bronx");
  expect(parsePosting("We're hiring a data analyst, $90k-$120k, hybrid in Brooklyn").area).toBe("brooklyn");
  expect(parsePosting("We're hiring a data analyst, $90k-$120k, hybrid in Staten Island").area).toBe("staten_island");
});

import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

test("intern reads as the internship job type it states", () => {
  expect(parsePosting("We're hiring a data analyst intern, $90k-$120k, remote").jobType).toBe("internship");
  expect(parsePosting("Intern role: data analyst, $90k-$120k, remote").jobType).toBe("internship");
  expect(parsePosting("We're hiring summer interns, $90k-$120k, remote").jobType).toBe("internship");
});

test("existing job types and refusals are unchanged", () => {
  expect(parsePosting("We're hiring a data analyst, internship, $90k-$120k, remote").jobType).toBe("internship");
  expect(parsePosting("We're hiring a data analyst, not an intern, $90k-$120k, remote").jobType).toBeUndefined();
  expect(parsePosting("We're hiring a data analyst, no interns, $90k-$120k, remote").jobType).toBeUndefined();
  expect(parsePosting("We're hiring an internal tools engineer, $90k-$120k, remote").jobType).toBeUndefined();
  expect(parsePosting("We're hiring a data analyst, full-time, $90k-$120k, remote").jobType).toBe("full_time");
  expect(parsePosting("We're hiring a data analyst, contract, $90k-$120k, remote").jobType).toBe("contract");
  expect(parsePosting("We're hiring a data analyst, $90k-$120k, remote").jobType).toBeUndefined();
});

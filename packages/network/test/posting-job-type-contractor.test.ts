import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

test("contractor reads as the contract job type it states", () => {
  expect(parsePosting("We're hiring a data analyst, contractor, $90k-$120k, remote").jobType).toBe("contract");
  expect(parsePosting("Contractor role: data analyst, $90k-$120k, remote").jobType).toBe("contract");
  expect(parsePosting("We're hiring a data analyst, independent contractor, $90k-$120k, remote").jobType).toBe("contract");
  expect(parsePosting("We're hiring contractors, $90k-$120k, remote").jobType).toBe("contract");
});

test("existing job types and refusals are unchanged", () => {
  expect(parsePosting("We're hiring a data analyst, contract, $90k-$120k, remote").jobType).toBe("contract");
  expect(parsePosting("We're hiring a data analyst, full-time, $90k-$120k, remote").jobType).toBe("full_time");
  expect(parsePosting("We're hiring a data analyst, not a contractor, $90k-$120k, remote").jobType).toBeUndefined();
  expect(parsePosting("We're hiring a data analyst, $90k-$120k, remote").jobType).toBeUndefined();
});

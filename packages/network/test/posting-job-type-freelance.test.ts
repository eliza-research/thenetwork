import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

test("freelance, temporary, and fixed-term roles read as the contract job type", () => {
  expect(parsePosting("We're hiring a data analyst, freelance, $90k-$120k, remote").jobType).toBe("contract");
  expect(parsePosting("We're hiring a data analyst, freelancer, $90k-$120k, remote").jobType).toBe("contract");
  expect(parsePosting("We're hiring a data analyst, temporary, $90k-$120k, remote").jobType).toBe("contract");
  expect(parsePosting("We're hiring a data analyst, fixed-term, $90k-$120k, remote").jobType).toBe("contract");
  expect(parsePosting("We're hiring a data analyst, fixed term, $90k-$120k, remote").jobType).toBe("contract");
});

test("a refused form and existing job types are unchanged", () => {
  expect(parsePosting("We're hiring a data analyst, not freelance, $90k-$120k, remote").jobType).toBeUndefined();
  expect(parsePosting("We're hiring a data analyst, not a freelancer, contract, $90k-$120k, remote").jobType).toBe("contract");
  expect(parsePosting("We're hiring a data analyst, contract, $90k-$120k, remote").jobType).toBe("contract");
  expect(parsePosting("We're hiring a data analyst, full-time, $90k-$120k, remote").jobType).toBe("full_time");
  expect(parsePosting("We're hiring a data analyst, $90k-$120k, remote").jobType).toBeUndefined();
});

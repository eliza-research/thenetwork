import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

test("fulltime and parttime read as the job type they state", () => {
  expect(parsePosting("We're hiring a data analyst, $90k-$120k, remote, fulltime").jobType).toBe("full_time");
  expect(parsePosting("We're hiring a data analyst, $90k-$120k, remote, parttime").jobType).toBe("part_time");
});

test("a refusal leaves the stated job type in effect", () => {
  expect(parsePosting("Hiring an editor, parttime, not fulltime").jobType).toBe("part_time");
  expect(parsePosting("Hiring an editor, no parttime roles").jobType).toBeUndefined();
});

test("existing job types are unchanged", () => {
  expect(parsePosting("We're hiring a data analyst, $90k-$120k, remote, full-time").jobType).toBe("full_time");
  expect(parsePosting("We're hiring a data analyst, $90k-$120k, remote, part time").jobType).toBe("part_time");
  expect(parsePosting("We're hiring a data analyst, $90k-$120k, remote, contract").jobType).toBe("contract");
  expect(parsePosting("We're hiring a data analyst, $90k-$120k, remote").jobType).toBeUndefined();
});

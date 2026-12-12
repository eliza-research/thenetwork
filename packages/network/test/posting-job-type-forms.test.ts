import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

// A job post that says "fulltime" or "parttime" states the same job type as
// "full-time" or "part-time", which already parse; dropping the one-word
// forms leaves the job type unknown in the read-back.
test("fulltime and parttime read as the job type they state", () => {
  expect(parsePosting("We're hiring a data analyst, $90k-$120k, remote, fulltime").jobType).toBe("full_time");
  expect(parsePosting("We're hiring a data analyst, $90k-$120k, remote, parttime").jobType).toBe("part_time");
});

test("existing job types are unchanged", () => {
  expect(parsePosting("We're hiring a data analyst, $90k-$120k, remote, full-time").jobType).toBe("full_time");
  expect(parsePosting("We're hiring a data analyst, $90k-$120k, remote, part time").jobType).toBe("part_time");
  expect(parsePosting("We're hiring a data analyst, $90k-$120k, remote, contract").jobType).toBe("contract");
  expect(parsePosting("We're hiring a data analyst, $90k-$120k, remote").jobType).toBeUndefined();
});

import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

test("a 1099 posting is read as contract work, not as 1099 openings", () => {
  const role = parsePosting("We're hiring a data analyst, 1099 role, $90k-$120k, remote");
  expect(role.jobType).toBe("contract");
  expect(role.openings).toBeUndefined();
  const position = parsePosting("We're hiring a data analyst, 1099 position, $90k-$120k, remote");
  expect(position.jobType).toBe("contract");
  expect(position.openings).toBeUndefined();
  expect(parsePosting("We're hiring a data analyst, 1099, $90k-$120k, remote").jobType).toBe("contract");
  expect(parsePosting("We're hiring a data analyst, 1099 contractor, $90k-$120k, remote").jobType).toBe("contract");
});

test("a refused 1099 form and a plain openings count are unchanged", () => {
  expect(parsePosting("We're hiring a data analyst, not 1099, full-time, $90k-$120k, remote").jobType).toBe("full_time");
  expect(parsePosting("We're hiring a data analyst, 1099 is not available, full-time, $90k-$120k, remote").jobType).toBe("full_time");
  expect(parsePosting("We're hiring a data analyst, 2 roles, $90k-$120k, remote").openings).toBe(2);
  expect(parsePosting("We're hiring a data analyst, contract, $90k-$120k, remote").jobType).toBe("contract");
  expect(parsePosting("We're hiring a data analyst, $90k-$120k, remote").jobType).toBeUndefined();
});

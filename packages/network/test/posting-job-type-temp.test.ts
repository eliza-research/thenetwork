import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

test("a temp-to-hire or temp role posting is read as contract work", () => {
  expect(parsePosting("We're hiring a data analyst, temp-to-hire, $90k-$120k, remote").jobType).toBe("contract");
  expect(parsePosting("We're hiring a data analyst, temp to hire, $90k-$120k, remote").jobType).toBe("contract");
  expect(parsePosting("We're hiring a data analyst, temp role, $90k-$120k, remote").jobType).toBe("contract");
  expect(parsePosting("We're hiring a data analyst, temp position, $90k-$120k, remote").jobType).toBe("contract");
  expect(parsePosting("We're hiring a data analyst, temp roles, $90k-$120k, remote").jobType).toBe("contract");
  expect(parsePosting("We're hiring a data analyst, temp positions, $90k-$120k, remote").jobType).toBe("contract");
});

test("the spelled-out forms, a refused temp form, and no temp form are unchanged", () => {
  expect(parsePosting("We're hiring a data analyst, temporary role, $90k-$120k, remote").jobType).toBe("contract");
  expect(parsePosting("We're hiring a data analyst, contract-to-hire, $90k-$120k, remote").jobType).toBe("contract");
  expect(parsePosting("We're hiring a data analyst, not temp-to-hire, full-time, $90k-$120k, remote").jobType).toBe("full_time");
  expect(parsePosting("We're hiring a data analyst, temp-to-hire is not available, full-time, $90k-$120k, remote").jobType).toBe("full_time");
  expect(parsePosting("We're hiring a data analyst, not temp roles, full-time, $90k-$120k, remote").jobType).toBe("full_time");
  expect(parsePosting("We're hiring a warehouse associate, temperature controlled, $90k-$120k, remote").jobType).toBeUndefined();
  expect(parsePosting("We're hiring a data analyst, $90k-$120k, remote").jobType).toBeUndefined();
});

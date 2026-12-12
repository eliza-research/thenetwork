import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

// A job post that says sponsorship is "provided" or that the employer offers
// it states the same offer as "sponsorship available", which already parses;
// dropping those forms leaves sponsorship unknown for candidates who need it.
test("a stated sponsorship offer reads as sponsors", () => {
  expect(parsePosting("We're hiring a data analyst, $90k-$120k, remote, sponsorship provided").sponsors).toBe(true);
  expect(parsePosting("We're hiring a data analyst, $90k-$120k, remote, visa sponsorship is offered").sponsors).toBe(true);
  expect(parsePosting("We're hiring a data analyst, $90k-$120k, remote, we offer sponsorship").sponsors).toBe(true);
  expect(parsePosting("We're hiring a data analyst, $90k-$120k, remote, we provide visa sponsorship").sponsors).toBe(true);
});

test("existing sponsorship readings are unchanged", () => {
  expect(parsePosting("We're hiring a data analyst, $90k-$120k, remote, sponsorship available").sponsors).toBe(true);
  expect(parsePosting("We're hiring a data analyst, $90k-$120k, remote, no sponsorship").sponsors).toBe(false);
  expect(parsePosting("We're hiring a data analyst, $90k-$120k, remote, sponsorship is not provided").sponsors).toBeUndefined();
  expect(parsePosting("We're hiring a data analyst, $90k-$120k, remote").sponsors).toBeUndefined();
});

import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

test("a sponsorship refusal scoped to another group does not override an offer", () => {
  expect(parsePosting("hiring a data analyst, $90k-$120k, remote, sponsorship available, no sponsorship for interns").sponsors).toBe(true);
  expect(parsePosting("hiring a data analyst, $90k-$120k, remote, no sponsorship for contractors, sponsorship available for this role").sponsors).toBe(true);
});

test("a general sponsorship refusal or offer is unchanged", () => {
  expect(parsePosting("hiring a data analyst, $90k-$120k, remote, no sponsorship available").sponsors).toBe(false);
  expect(parsePosting("hiring a data analyst, $90k-$120k, remote, sponsorship available").sponsors).toBe(true);
});

test("scoped refusals in other refusal forms, and this-opening scope", () => {
  const base = "hiring a data analyst, $90k-$120k, remote, sponsorship available, ";
  expect(parsePosting(base + "sponsorship unavailable for interns").sponsors).toBe(true);
  expect(parsePosting(base + "we don't sponsor interns").sponsors).toBe(true);
  expect(parsePosting(base + "cannot provide sponsorship for interns").sponsors).toBe(true);
  expect(parsePosting(base + "we aren't offering sponsorship for interns").sponsors).toBe(true);
  expect(parsePosting("hiring a data analyst, $90k-$120k, remote, sponsorship available for some teams, no sponsorship for this opening").sponsors).toBe(false);
});

test("a scoped sponsorship group does not set job type or seniority", () => {
  const d = parsePosting("hiring a data analyst, $90k-$120k, remote, sponsorship available, no sponsorship for interns");
  expect(d.sponsors).toBe(true);
  expect(d.jobType).toBeUndefined();
  expect(d.seniority).toBeUndefined();
  expect(parsePosting("hiring a data analyst, $90k-$120k, remote, sponsorship for contractors only").jobType).toBeUndefined();
  expect(parsePosting("hiring an intern, $90k-$120k, remote").jobType).toBe("internship");
});

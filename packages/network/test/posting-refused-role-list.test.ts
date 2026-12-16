import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

test("a coordinated refused role list saves none of its roles as the job type or level", () => {
  expect(parsePosting("We're hiring a data analyst, no interns or contractors, senior, full-time, $90k-$120k, remote"))
    .toMatchObject({ jobType: "full_time", seniority: 3 });
  expect(parsePosting("We're hiring a data analyst, no contractors or interns, senior, full-time, $90k-$120k, remote"))
    .toMatchObject({ jobType: "full_time", seniority: 3 });
  expect(parsePosting("We're hiring a data analyst, interns or contractors are not allowed, full-time, $90k-$120k, remote").jobType)
    .toBe("full_time");
});

test("stated roles are unchanged", () => {
  expect(parsePosting("We're hiring a data analyst intern, $90k-$120k, remote"))
    .toMatchObject({ jobType: "internship", seniority: 1 });
  expect(parsePosting("We're hiring a data analyst, contract or full-time, $90k-$120k, remote").jobType).toBe("contract");
  expect(parsePosting("We're hiring a data analyst, no interns, senior, full-time, $90k-$120k, remote"))
    .toMatchObject({ jobType: "full_time", seniority: 3 });
});

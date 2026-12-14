import { expect, test } from "vitest";
import { parsePosting, postingReplyQualified } from "../src/jobs.ts";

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

test("a collaborator, declined term or benefit never sets the job type", () => {
  for (const detail of ["working with freelancers", "no freelancers", "freelancers not allowed",
    "temporary workers not wanted", "temporary workers are not wanted", "fixed-term workers not allowed",
    "freelance workers not wanted", "temporary staff not wanted", "working with temporary workers",
    "managing freelance workers", "managing freelancers",
    "not looking for a freelancer", "temporary visa sponsorship", "temporary housing"]) {
    expect(parsePosting("Hiring a designer, remote, $90k-$120k, " + detail).jobType, detail).toBeUndefined();
  }
  expect(parsePosting("Hiring a freelance writer managing contractors").jobType).toBe("contract");
  expect(parsePosting("We're hiring temporary workers, $90k-$120k, remote").jobType).toBe("contract");
  expect(postingReplyQualified("Yes, not fixed term", { jobType: "contract" })).toBe(true);
});

test("bare contract-cue experience does not set the job type", () => {
  for (const detail of ["freelance experience required", "temporary experience required",
    "fixed-term experience required", "fixed term experience required", "freelancer experience required"]) {
    expect(parsePosting("Hiring an editor, $90k-$120k, remote, " + detail).jobType, detail).toBeUndefined();
  }
  expect(parsePosting("Hiring a freelance editor, $90k-$120k, remote").jobType).toBe("contract");
});

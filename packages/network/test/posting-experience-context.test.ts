import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

// spec/postingPolicy.md, "Story: Publish a job with a clear pay range": publish only a posting the
// Network can use. A years-of-experience item names a skill only after "in"; a setting such as
// "in a fast-paced environment" is not a must-have skill that a candidate can hold.
const base = "hiring a data analyst, $90k-$120k, hybrid in Brooklyn, requirements: SQL, ";

test("a years-of-experience item in a setting is not a must-have skill", () => {
  for (const item of [
    "5+ years of experience in a fast-paced environment",
    "5+ years of experience in a customer-facing role",
    "at least 2 years of experience in the hospitality industry",
    "2+ years of experience in an agency setting",
    "3 years of experience in a similar role",
  ]) expect(parsePosting(base + item).must, item).toEqual([{ skill: "sql", level: 2 }]);
});

test("a years-of-experience item in a skill keeps the skill", () => {
  expect(parsePosting(base + "3+ years of experience in software development").must)
    .toEqual([{ skill: "sql", level: 2 }, { skill: "software_development", level: 2 }]);
  expect(parsePosting(base + "2+ years of experience in python (4)").must)
    .toEqual([{ skill: "sql", level: 2 }, { skill: "python", level: 4 }]);
});

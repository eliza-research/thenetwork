import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing no-agencies clause is not a must-have skill", () => {
  for (const tail of ["no agencies please", "no agencies", "no recruiters please", "no recruiters",
    "principals only", "direct applicants only", "no third parties", "no third-party recruiters"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("a trailing local-candidates clause is not a must-have skill", () => {
  for (const tail of ["local candidates only", "local candidates preferred", "local applicants only",
    "must live in the us", "must reside in texas", "candidates must reside in texas"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("agency, recruiter and local skills survive", () => {
  expect(post("agency management").must)
    .toEqual([...onlySql, { skill: "agency_management", level: 2 }]);
  expect(post("recruiter training").must)
    .toEqual([...onlySql, { skill: "recruiter_training", level: 2 }]);
  expect(post("local marketing").must)
    .toEqual([...onlySql, { skill: "local_marketing", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

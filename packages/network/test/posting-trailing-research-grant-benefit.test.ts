import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["research grant benefit", "research grant benefit program", "research grant provided benefit", "research grant allowance benefit", "research grant stipend benefit", "research grant coverage benefit", "research grant perk benefit program", "research grant access benefit program", "research grant benefit provided", "employee research grant benefit", "research grant benefit program provided", "research grant benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["research grant benefit included", "research-grant benefit", "research-grant benefit program", "research grant benefit package", "includes research grant benefit", "free research grant benefit", "research grant benefit-program", "research-grant benefit-program", "research grant-benefit", "research-grant-benefit", "research grant-benefit program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("research grant benefit.").must).toEqual(onlySql);
  expect(post("research  grant benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("research analysis").must).toEqual([...onlySql, { skill: "research_analysis", level: 2 }]);
  expect(post("grant writing").must).toEqual([...onlySql, { skill: "grant_writing", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

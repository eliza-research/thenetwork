import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["charity match benefit", "charity match benefit program", "charity match provided benefit", "charity match allowance benefit", "charity match stipend benefit", "charity match coverage benefit", "charity match perk benefit program", "charity match access benefit program", "charity match benefit provided", "employee charity match benefit", "charity match benefit program provided", "charity match benefits", "charity match benefit included", "charity match benefit package", "includes charity match benefit", "free charity match benefit", "charity match benefit-program", "charity-match benefit-program", "charity match benefit plan", "charity match benefit offered", "charity match benefits program", "charity match-benefit", "charity-match benefit", "charity-match-benefit", "charity match-benefit program", "charity match benefits package", "employee charity match benefits", "charity match benefits included", "charity-match benefits", "charity match benefits plan", "charity match benefits offered", "includes charity match benefits", "free charity match benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["a charity match benefit", "the charity match benefit", "(charity match benefit)", "charity match benefit?", "charity match benefit:", "charity match benefits program provided", "charity\u2013match benefit", "a charity match benefits", "the charity match benefits", "free charity match benefits program", "includes charity match benefit program", "free charity match benefit program", "charity match benefit available", "charity match benefits available", "employee charity match benefits program", "our charity match benefit", "with charity match benefit", "charity match\u2013benefit", "charity match benefit for employees", "charity match benefits for employees", "charity match benefit for all employees", "charity match benefits for all employees", "charity match benefit for staff", "charity match benefits for staff", "charity match benefit for all staff", "charity match benefits for all staff", "charity\u2014match benefit", "charity match\u2014benefit", "charity\u2014match benefits", "charity match\u2014benefits", "charity\u2013match benefits", "charity match\u2013benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("charity match benefit.").must).toEqual(onlySql);
  expect(post("charity  match benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("recruiting coordination").must).toEqual([...onlySql, { skill: "recruiting_coordination", level: 2 }]);
  expect(post("community outreach").must).toEqual([...onlySql, { skill: "community_outreach", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

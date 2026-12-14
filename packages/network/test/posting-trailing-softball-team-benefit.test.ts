import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["softball team benefit", "softball team benefit program", "softball team provided benefit", "softball team allowance benefit", "softball team stipend benefit", "softball team coverage benefit", "softball team perk benefit program", "softball team access benefit program", "softball team benefit provided", "employee softball team benefit", "softball team benefit program provided", "softball team benefits", "softball team benefit included", "softball team benefit package", "includes softball team benefit", "free softball team benefit", "softball team benefit-program", "softball-team benefit-program", "softball team benefit plan", "softball team benefit offered", "softball team benefits program", "softball team-benefit", "softball-team benefit", "softball-team-benefit", "softball team-benefit program", "softball team benefits package", "employee softball team benefits", "softball team benefits included", "softball-team benefits", "softball team benefits plan", "softball team benefits offered", "includes softball team benefits", "free softball team benefits", "a softball team benefit", "the softball team benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["(softball team benefit)", "softball team benefit?", "softball team benefit:", "softball team benefits program provided", "softball\u2013team benefit", "a softball team benefits", "the softball team benefits", "free softball team benefits program", "includes softball team benefit program", "free softball team benefit program", "softball team benefit available", "softball team benefits available", "employee softball team benefits program", "our softball team benefit", "with softball team benefit", "softball team\u2013benefit", "softball team benefit for employees", "softball team benefits for employees", "softball team benefit for all employees", "softball team benefits for all employees", "softball team benefit for staff", "softball team benefits for staff", "softball team benefit for all staff", "softball team benefits for all staff", "softball\u2014team benefit", "softball team\u2014benefit", "softball\u2014team benefits", "softball team\u2014benefits", "softball\u2013team benefits", "softball team\u2013benefits", "softball team-benefits", "softball-team-benefits", "softball team-benefits program", "softball-team benefits program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("softball team benefit.").must).toEqual(onlySql);
  expect(post("softball  team benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("recruiting coordination").must).toEqual([...onlySql, { skill: "recruiting_coordination", level: 2 }]);
  expect(post("community outreach").must).toEqual([...onlySql, { skill: "community_outreach", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["hiking group benefit", "hiking group benefit program", "hiking group provided benefit", "hiking group allowance benefit", "hiking group stipend benefit", "hiking group coverage benefit", "hiking group perk benefit program", "hiking group access benefit program", "hiking group benefit provided", "employee hiking group benefit", "hiking group benefit program provided", "hiking group benefits", "hiking group benefit included", "hiking group benefit package", "includes hiking group benefit", "free hiking group benefit", "hiking group benefit-program", "hiking-group benefit-program", "hiking group benefit plan", "hiking group benefit offered", "hiking group benefits program", "hiking group-benefit", "hiking-group benefit", "hiking-group-benefit", "hiking group-benefit program", "hiking group benefits package", "employee hiking group benefits", "hiking group benefits included", "hiking-group benefits", "hiking group benefits plan", "hiking group benefits offered", "includes hiking group benefits", "free hiking group benefits", "a hiking group benefit", "the hiking group benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["(hiking group benefit)", "hiking group benefit?", "hiking group benefit:", "hiking group benefits program provided", "hiking\u2013group benefit", "a hiking group benefits", "the hiking group benefits", "free hiking group benefits program", "includes hiking group benefit program", "free hiking group benefit program", "hiking group benefit available", "hiking group benefits available", "employee hiking group benefits program", "our hiking group benefit", "with hiking group benefit", "hiking group\u2013benefit", "hiking group benefit for employees", "hiking group benefits for employees", "hiking group benefit for all employees", "hiking group benefits for all employees", "hiking group benefit for staff", "hiking group benefits for staff", "hiking group benefit for all staff", "hiking group benefits for all staff", "hiking\u2014group benefit", "hiking group\u2014benefit", "hiking\u2014group benefits", "hiking group\u2014benefits", "hiking\u2013group benefits", "hiking group\u2013benefits", "hiking group-benefits", "hiking-group-benefits", "hiking group-benefits program", "hiking-group benefits program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("hiking group benefit.").must).toEqual(onlySql);
  expect(post("hiking  group benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("recruiting coordination").must).toEqual([...onlySql, { skill: "recruiting_coordination", level: 2 }]);
  expect(post("community outreach").must).toEqual([...onlySql, { skill: "community_outreach", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

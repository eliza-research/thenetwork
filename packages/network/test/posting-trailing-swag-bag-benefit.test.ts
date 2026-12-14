import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["swag bag benefit", "swag bag benefit program", "swag bag provided benefit", "swag bag allowance benefit", "swag bag stipend benefit", "swag bag coverage benefit", "swag bag perk benefit program", "swag bag access benefit program", "swag bag benefit provided", "employee swag bag benefit", "swag bag benefit program provided", "swag bag benefits", "swag bag benefit included", "swag bag benefit package", "includes swag bag benefit", "free swag bag benefit", "swag bag benefit-program", "swag-bag benefit-program", "swag bag benefit plan", "swag bag benefit offered", "swag bag benefits program", "swag bag-benefit", "swag-bag benefit", "swag-bag-benefit", "swag bag-benefit program", "swag bag benefits package", "employee swag bag benefits", "swag bag benefits included", "swag-bag benefits", "swag bag benefits plan", "swag bag benefits offered", "includes swag bag benefits", "free swag bag benefits", "a swag bag benefit", "the swag bag benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["(swag bag benefit)", "swag bag benefit?", "swag bag benefit:", "swag bag benefits program provided", "swag\u2013bag benefit", "a swag bag benefits", "the swag bag benefits", "free swag bag benefits program", "includes swag bag benefit program", "free swag bag benefit program", "swag bag benefit available", "swag bag benefits available", "employee swag bag benefits program", "our swag bag benefit", "with swag bag benefit", "swag bag\u2013benefit", "swag bag benefit for employees", "swag bag benefits for employees", "swag bag benefit for all employees", "swag bag benefits for all employees", "swag bag benefit for staff", "swag bag benefits for staff", "swag bag benefit for all staff", "swag bag benefits for all staff", "swag\u2014bag benefit", "swag bag\u2014benefit", "swag\u2014bag benefits", "swag bag\u2014benefits", "swag\u2013bag benefits", "swag bag\u2013benefits", "swag bag-benefits", "swag-bag-benefits", "swag bag-benefits program", "swag-bag benefits program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("swag bag benefit.").must).toEqual(onlySql);
  expect(post("swag  bag benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("recruiting coordination").must).toEqual([...onlySql, { skill: "recruiting_coordination", level: 2 }]);
  expect(post("community outreach").must).toEqual([...onlySql, { skill: "community_outreach", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["meal reimbursement benefit", "meal reimbursement benefit program", "meal reimbursement provided benefit", "meal reimbursement allowance benefit", "meal reimbursement stipend benefit", "meal reimbursement coverage benefit", "meal reimbursement perk benefit program", "meal reimbursement benefit provided", "employee meal reimbursement benefit", "meal reimbursement benefits", "meal reimbursement benefit included", "meal reimbursement benefit package", "includes meal reimbursement benefit", "free meal reimbursement benefit", "meal reimbursement benefit-program", "meal-reimbursement benefit-program", "meal reimbursement benefit plan", "meal reimbursement benefit offered", "meal reimbursement benefits program", "meal reimbursement-benefit", "meal-reimbursement benefit", "meal-reimbursement-benefit", "meal reimbursement-benefit program", "meal reimbursement benefits package", "employee meal reimbursement benefits", "meal reimbursement benefits included"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["meal-reimbursement benefits", "meal reimbursement benefits plan", "meal reimbursement benefits offered", "includes meal reimbursement benefits", "free meal reimbursement benefits", "a meal reimbursement benefit", "the meal reimbursement benefit", "(meal reimbursement benefit)", "meal reimbursement benefit?", "meal reimbursement benefit:", "meal\u2013reimbursement benefit", "a meal reimbursement benefits", "the meal reimbursement benefits", "free meal reimbursement benefits program", "free meal reimbursement benefit program", "meal reimbursement benefit available", "meal reimbursement benefits available", "our meal reimbursement benefit", "with meal reimbursement benefit", "meal reimbursement\u2013benefit", "meal reimbursement benefit for employees", "meal reimbursement benefit for staff", "meal reimbursement benefits for staff", "meal reimbursement benefit for all staff", "meal\u2014reimbursement benefit", "meal reimbursement\u2014benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("meal reimbursement benefit.").must).toEqual(onlySql);
  expect(post("meal  reimbursement benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("catering operations").must).toEqual([...onlySql, { skill: "catering_operations", level: 2 }]);
  expect(post("food service").must).toEqual([...onlySql, { skill: "food_service", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

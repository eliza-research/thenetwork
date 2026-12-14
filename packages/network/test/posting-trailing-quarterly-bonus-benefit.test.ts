import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["quarterly bonus benefit", "quarterly bonus benefit program", "quarterly bonus provided benefit", "quarterly bonus allowance benefit", "quarterly bonus stipend benefit", "quarterly bonus coverage benefit", "quarterly bonus perk benefit program", "quarterly bonus access benefit program", "quarterly bonus benefit provided", "employee quarterly bonus benefit", "quarterly bonus benefit program provided", "quarterly bonus benefits", "quarterly bonus benefit included", "quarterly bonus benefit package", "includes quarterly bonus benefit", "free quarterly bonus benefit", "quarterly bonus benefit-program", "quarterly-bonus benefit-program", "quarterly bonus benefit plan", "quarterly bonus benefit offered"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["quarterly bonus benefits program", "quarterly bonus-benefit", "quarterly-bonus benefit", "quarterly-bonus-benefit", "quarterly bonus-benefit program", "quarterly bonus benefits package", "employee quarterly bonus benefits", "quarterly bonus benefits included", "quarterly-bonus benefits", "quarterly bonus benefits plan", "quarterly bonus benefits offered", "includes quarterly bonus benefits", "free quarterly bonus benefits", "a quarterly bonus benefit", "the quarterly bonus benefit", "(quarterly bonus benefit)", "quarterly bonus benefit?", "quarterly bonus benefit:", "quarterly\u2013bonus benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("quarterly bonus benefit.").must).toEqual(onlySql);
  expect(post("quarterly  bonus benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("payroll processing").must).toEqual([...onlySql, { skill: "payroll_processing", level: 2 }]);
  expect(post("financial planning").must).toEqual([...onlySql, { skill: "financial_planning", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

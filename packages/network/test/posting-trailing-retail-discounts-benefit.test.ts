import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["retail discounts benefit", "retail discounts benefit program", "retail discounts provided benefit", "retail discounts allowance benefit", "retail discounts stipend benefit", "retail discounts coverage benefit", "retail discounts perk benefit program", "retail discounts access benefit program", "retail discounts benefit provided", "employee retail discounts benefit", "retail discounts benefits", "retail discounts benefit included", "retail discounts benefit package", "includes retail discounts benefit", "free retail discounts benefit", "retail discounts benefit-program", "retail-discounts benefit-program", "retail discounts benefit plan", "retail discounts benefit offered", "retail discounts benefits program", "retail discounts-benefit", "retail-discounts benefit", "retail-discounts-benefit", "retail discounts-benefit program", "retail discounts benefits package"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["employee retail discounts benefits", "retail discounts benefits included", "retail-discounts benefits", "retail discounts benefits plan", "retail discounts benefits offered", "includes retail discounts benefits", "free retail discounts benefits", "a retail discounts benefit", "the retail discounts benefit", "(retail discounts benefit)", "retail discounts benefit?", "retail discounts benefit:", "retail\u2013discounts benefit", "a retail discounts benefits", "the retail discounts benefits", "free retail discounts benefits program", "free retail discounts benefit program", "retail discounts benefit available", "retail discounts benefits available", "our retail discounts benefit", "with retail discounts benefit", "retail discounts\u2013benefit", "retail discounts benefit for employees", "retail discounts benefits for employees"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("retail discounts benefit.").must).toEqual(onlySql);
  expect(post("retail  discounts benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("payroll processing").must).toEqual([...onlySql, { skill: "payroll_processing", level: 2 }]);
  expect(post("financial planning").must).toEqual([...onlySql, { skill: "financial_planning", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["retirement coaching benefit", "retirement coaching benefit program", "retirement coaching provided benefit", "retirement coaching allowance benefit", "retirement coaching stipend benefit", "retirement coaching coverage benefit", "retirement coaching perk benefit program", "retirement coaching benefit provided", "employee retirement coaching benefit", "retirement coaching benefits", "retirement coaching benefit included", "retirement coaching benefit package", "includes retirement coaching benefit", "free retirement coaching benefit", "retirement coaching benefit-program", "retirement-coaching benefit-program", "retirement coaching benefit plan", "retirement coaching benefit offered", "retirement coaching benefits program", "retirement coaching-benefit", "retirement-coaching benefit", "retirement-coaching-benefit", "retirement coaching-benefit program", "retirement coaching benefits package", "employee retirement coaching benefits", "retirement coaching benefits included", "retirement-coaching benefits", "retirement coaching benefits plan", "retirement coaching benefits offered", "includes retirement coaching benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["free retirement coaching benefits", "a retirement coaching benefit", "the retirement coaching benefit", "(retirement coaching benefit)", "retirement coaching benefit?", "retirement coaching benefit:", "retirement\u2013coaching benefit", "a retirement coaching benefits", "the retirement coaching benefits", "free retirement coaching benefit program", "retirement coaching benefit available", "retirement coaching benefits available", "our retirement coaching benefit", "with retirement coaching benefit", "retirement coaching\u2013benefit", "retirement coaching benefit for staff", "retirement coaching benefits for staff", "retirement\u2014coaching benefit", "retirement coaching\u2014benefit", "retirement\u2014coaching benefits", "retirement coaching\u2014benefits", "retirement\u2013coaching benefits", "retirement coaching\u2013benefits", "retirement coaching-benefits", "retirement-coaching-benefits", "retirement coaching-benefits program", "retirement-coaching benefits program", "retirement coaching benefit for all employees", "retirement coaching benefits for all employees"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("retirement coaching benefit.").must).toEqual(onlySql);
  expect(post("retirement  coaching benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("payroll processing").must).toEqual([...onlySql, { skill: "payroll_processing", level: 2 }]);
  expect(post("financial planning").must).toEqual([...onlySql, { skill: "financial_planning", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

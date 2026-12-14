import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["loan repayment benefit", "loan repayment benefit program", "loan repayment provided benefit", "loan repayment allowance benefit", "loan repayment stipend benefit", "loan repayment coverage benefit", "loan repayment perk benefit program", "loan repayment access benefit program", "loan repayment benefit provided", "employee loan repayment benefit", "loan repayment benefit program provided", "loan repayment benefits", "loan repayment benefit included", "loan repayment benefit package", "includes loan repayment benefit", "free loan repayment benefit", "loan repayment benefit-program", "loan-repayment benefit-program", "loan repayment benefit plan", "loan repayment benefit offered", "loan repayment benefits program", "loan repayment-benefit", "loan-repayment benefit", "loan-repayment-benefit", "loan repayment-benefit program", "loan repayment benefits package", "employee loan repayment benefits", "loan repayment benefits included", "loan-repayment benefits", "loan repayment benefits plan", "loan repayment benefits offered", "includes loan repayment benefits", "free loan repayment benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["a loan repayment benefit", "the loan repayment benefit", "(loan repayment benefit)", "loan repayment benefit?", "loan repayment benefit:", "loan repayment benefits program provided", "loan\u2013repayment benefit", "a loan repayment benefits", "the loan repayment benefits", "free loan repayment benefits program", "includes loan repayment benefit program", "free loan repayment benefit program", "loan repayment benefit available", "loan repayment benefits available", "employee loan repayment benefits program", "our loan repayment benefit", "with loan repayment benefit", "loan repayment\u2013benefit", "loan repayment benefit for employees", "loan repayment benefits for employees", "loan repayment benefit for all employees", "loan repayment benefit for staff", "loan repayment benefits for staff", "loan repayment benefit for all staff", "loan repayment benefits for all staff", "loan\u2014repayment benefit", "loan repayment\u2014benefit", "loan\u2014repayment benefits", "loan repayment\u2014benefits", "loan\u2013repayment benefits", "loan repayment\u2013benefits", "loan repayment-benefits", "loan-repayment-benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("loan repayment benefit.").must).toEqual(onlySql);
  expect(post("loan  repayment benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("payroll processing").must).toEqual([...onlySql, { skill: "payroll_processing", level: 2 }]);
  expect(post("financial planning").must).toEqual([...onlySql, { skill: "financial_planning", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["expense reimbursement benefit", "expense reimbursement benefit program", "expense reimbursement provided benefit", "expense reimbursement allowance benefit", "expense reimbursement stipend benefit", "expense reimbursement coverage benefit", "expense reimbursement benefit provided", "employee expense reimbursement benefit", "expense reimbursement benefits", "expense reimbursement benefit included", "expense reimbursement benefit package", "includes expense reimbursement benefit", "free expense reimbursement benefit", "expense reimbursement benefit-program", "expense-reimbursement benefit-program", "expense reimbursement benefit plan", "expense reimbursement benefit offered", "expense reimbursement benefits program", "expense reimbursement-benefit", "expense-reimbursement benefit", "expense-reimbursement-benefit", "expense reimbursement-benefit program", "expense reimbursement benefits package", "employee expense reimbursement benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["expense reimbursement benefits included", "expense-reimbursement benefits", "expense reimbursement benefits plan", "expense reimbursement benefits offered", "includes expense reimbursement benefits", "free expense reimbursement benefits", "a expense reimbursement benefit", "the expense reimbursement benefit", "(expense reimbursement benefit)", "expense reimbursement benefit?", "expense reimbursement benefit:", "expense\u2013reimbursement benefit", "a expense reimbursement benefits", "the expense reimbursement benefits", "expense reimbursement benefit available", "expense reimbursement benefits available", "our expense reimbursement benefit", "with expense reimbursement benefit", "expense reimbursement\u2013benefit", "expense reimbursement benefit for staff", "expense reimbursement benefits for staff", "expense\u2014reimbursement benefit", "expense reimbursement\u2014benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("expense reimbursement benefit.").must).toEqual(onlySql);
  expect(post("expense  reimbursement benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("payroll processing").must).toEqual([...onlySql, { skill: "payroll_processing", level: 2 }]);
  expect(post("financial planning").must).toEqual([...onlySql, { skill: "financial_planning", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

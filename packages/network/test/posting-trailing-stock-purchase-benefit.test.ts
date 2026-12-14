import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["stock purchase benefit", "stock purchase benefit program", "stock purchase provided benefit", "stock purchase allowance benefit", "stock purchase stipend benefit", "stock purchase coverage benefit", "stock purchase perk benefit program", "stock purchase access benefit program", "stock purchase benefit provided", "employee stock purchase benefit", "stock purchase benefit program provided", "stock purchase benefits", "stock purchase benefit included", "stock purchase benefit package", "includes stock purchase benefit", "free stock purchase benefit", "stock purchase benefit-program", "stock-purchase benefit-program", "stock purchase benefit plan", "stock purchase benefit offered", "stock purchase benefits program", "stock purchase-benefit", "stock-purchase benefit", "stock-purchase-benefit", "stock purchase-benefit program", "stock purchase benefits package", "employee stock purchase benefits", "stock purchase benefits included", "stock-purchase benefits", "stock purchase benefits plan", "stock purchase benefits offered", "includes stock purchase benefits", "free stock purchase benefits", "a stock purchase benefit", "the stock purchase benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["(stock purchase benefit)", "stock purchase benefit?", "stock purchase benefit:", "stock purchase benefits program provided", "stock\u2013purchase benefit", "a stock purchase benefits", "the stock purchase benefits", "free stock purchase benefits program", "includes stock purchase benefit program", "free stock purchase benefit program", "stock purchase benefit available", "stock purchase benefits available", "employee stock purchase benefits program", "our stock purchase benefit", "with stock purchase benefit", "stock purchase\u2013benefit", "stock purchase benefit for employees", "stock purchase benefits for employees", "stock purchase benefit for all employees", "stock purchase benefit for staff", "stock purchase benefits for staff", "stock purchase benefit for all staff", "stock purchase benefits for all staff", "stock\u2014purchase benefit", "stock purchase\u2014benefit", "stock\u2014purchase benefits", "stock purchase\u2014benefits", "stock\u2013purchase benefits", "stock purchase\u2013benefits", "stock purchase-benefits", "stock-purchase-benefits", "stock purchase-benefits program", "stock-purchase benefits program", "stock purchase benefits for all employees"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("stock purchase benefit.").must).toEqual(onlySql);
  expect(post("stock  purchase benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("payroll processing").must).toEqual([...onlySql, { skill: "payroll_processing", level: 2 }]);
  expect(post("financial planning").must).toEqual([...onlySql, { skill: "financial_planning", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

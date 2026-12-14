import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["stock grant benefit", "stock grant benefit program", "stock grant provided benefit", "stock grant allowance benefit", "stock grant stipend benefit", "stock grant coverage benefit", "stock grant perk benefit program", "stock grant access benefit program", "stock grant benefit provided", "employee stock grant benefit", "stock grant benefit program provided", "stock grant benefits", "stock grant benefit included", "stock grant benefit package", "includes stock grant benefit", "free stock grant benefit", "stock grant benefit-program", "stock-grant benefit-program", "stock grant benefit plan", "stock grant benefit offered", "stock grant benefits program", "stock grant-benefit", "stock-grant benefit", "stock-grant-benefit", "stock grant-benefit program", "stock grant benefits package", "employee stock grant benefits", "stock grant benefits included"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["stock-grant benefits", "stock grant benefits plan", "stock grant benefits offered", "includes stock grant benefits", "free stock grant benefits", "a stock grant benefit", "the stock grant benefit", "(stock grant benefit)", "stock grant benefit?", "stock grant benefit:", "stock grant benefits program provided", "stock\u2013grant benefit", "a stock grant benefits", "the stock grant benefits", "free stock grant benefits program", "includes stock grant benefit program", "free stock grant benefit program", "stock grant benefit available", "stock grant benefits available", "employee stock grant benefits program", "our stock grant benefit", "with stock grant benefit", "stock grant\u2013benefit", "stock grant benefit for employees", "stock grant benefits for employees", "stock grant benefit for all employees", "stock grant benefits for all employees"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("stock grant benefit.").must).toEqual(onlySql);
  expect(post("stock  grant benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("payroll processing").must).toEqual([...onlySql, { skill: "payroll_processing", level: 2 }]);
  expect(post("financial planning").must).toEqual([...onlySql, { skill: "financial_planning", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

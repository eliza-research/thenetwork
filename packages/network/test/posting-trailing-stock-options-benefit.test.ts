import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["stock options benefit", "stock options benefit program", "stock options provided benefit", "stock options allowance benefit", "stock options stipend benefit", "stock options coverage benefit", "stock options perk benefit program", "stock options access benefit program", "stock options benefit provided", "employee stock options benefit", "stock options benefit program provided", "stock options benefits", "stock options benefit included", "stock options benefit package", "includes stock options benefit", "free stock options benefit", "stock options benefit-program", "stock-options benefit-program", "stock options benefit plan", "stock options benefit offered"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["stock options benefits program", "stock options-benefit", "stock-options benefit", "stock-options-benefit", "stock options-benefit program", "stock options benefits package", "employee stock options benefits", "stock options benefits included", "stock-options benefits", "stock options benefits plan", "stock options benefits offered", "includes stock options benefits", "free stock options benefits", "a stock options benefit", "the stock options benefit", "(stock options benefit)", "stock options benefit?", "stock options benefit:", "stock options benefits program provided", "stock\u2013options benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("stock options benefit.").must).toEqual(onlySql);
  expect(post("stock  options benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("payroll processing").must).toEqual([...onlySql, { skill: "payroll_processing", level: 2 }]);
  expect(post("financial planning").must).toEqual([...onlySql, { skill: "financial_planning", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

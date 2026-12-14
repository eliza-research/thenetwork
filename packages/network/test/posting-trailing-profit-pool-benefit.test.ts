import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["profit pool benefit", "profit pool benefit program", "profit pool provided benefit", "profit pool allowance benefit", "profit pool stipend benefit", "profit pool coverage benefit", "profit pool perk benefit program", "profit pool access benefit program", "profit pool benefit provided", "employee profit pool benefit", "profit pool benefit program provided", "profit pool benefits", "profit pool benefit included", "profit pool benefit package", "includes profit pool benefit", "free profit pool benefit", "profit pool benefit-program", "profit-pool benefit-program", "profit pool benefit plan", "profit pool benefit offered", "profit pool benefits program", "profit pool-benefit", "profit-pool benefit", "profit-pool-benefit", "profit pool-benefit program", "profit pool benefits package", "employee profit pool benefits", "profit pool benefits included", "profit-pool benefits", "profit pool benefits plan", "profit pool benefits offered", "includes profit pool benefits", "free profit pool benefits", "a profit pool benefit", "the profit pool benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["(profit pool benefit)", "profit pool benefit?", "profit pool benefit:", "profit pool benefits program provided", "profit\u2013pool benefit", "a profit pool benefits", "the profit pool benefits", "free profit pool benefits program", "includes profit pool benefit program", "free profit pool benefit program", "profit pool benefit available", "profit pool benefits available", "employee profit pool benefits program", "our profit pool benefit", "with profit pool benefit", "profit pool\u2013benefit", "profit pool benefit for employees", "profit pool benefits for employees", "profit pool benefit for all employees", "profit pool benefits for all employees", "profit pool benefit for staff", "profit pool benefits for staff", "profit pool benefit for all staff", "profit pool benefits for all staff", "profit\u2014pool benefit", "profit pool\u2014benefit", "profit\u2014pool benefits", "profit pool\u2014benefits", "profit\u2013pool benefits", "profit pool\u2013benefits", "profit pool-benefits", "profit-pool-benefits", "profit pool-benefits program", "profit-pool benefits program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("profit pool benefit.").must).toEqual(onlySql);
  expect(post("profit  pool benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("payroll processing").must).toEqual([...onlySql, { skill: "payroll_processing", level: 2 }]);
  expect(post("financial planning").must).toEqual([...onlySql, { skill: "financial_planning", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

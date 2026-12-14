import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["financial advice benefit", "financial advice benefit program", "financial advice provided benefit", "financial advice allowance benefit", "financial advice stipend benefit", "financial advice coverage benefit", "financial advice perk benefit program", "financial advice access benefit program", "financial advice benefit provided", "employee financial advice benefit", "financial advice benefits", "financial advice benefit included", "financial advice benefit package", "includes financial advice benefit", "free financial advice benefit", "financial advice benefit-program", "financial-advice benefit-program", "financial advice benefit plan", "financial advice benefit offered", "financial advice benefits program", "financial advice-benefit", "financial-advice benefit", "financial-advice-benefit", "financial advice-benefit program", "financial advice benefits package", "employee financial advice benefits", "financial advice benefits included", "financial-advice benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["financial advice benefits plan", "financial advice benefits offered", "includes financial advice benefits", "free financial advice benefits", "a financial advice benefit", "the financial advice benefit", "(financial advice benefit)", "financial advice benefit?", "financial advice benefit:", "financial\u2013advice benefit", "a financial advice benefits", "the financial advice benefits", "free financial advice benefits program", "free financial advice benefit program", "financial advice benefit available", "financial advice benefits available", "our financial advice benefit", "with financial advice benefit", "financial advice\u2013benefit", "financial advice benefit for employees", "financial advice benefits for employees", "financial advice benefit for staff", "financial advice benefits for staff", "financial advice benefit for all staff", "financial advice benefits for all staff", "financial\u2014advice benefit", "financial advice\u2014benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("financial advice benefit.").must).toEqual(onlySql);
  expect(post("financial  advice benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("payroll processing").must).toEqual([...onlySql, { skill: "payroll_processing", level: 2 }]);
  expect(post("financial planning").must).toEqual([...onlySql, { skill: "financial_planning", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

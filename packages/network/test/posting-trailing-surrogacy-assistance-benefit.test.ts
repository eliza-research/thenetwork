import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["surrogacy assistance benefit", "surrogacy assistance benefit program", "surrogacy assistance provided benefit", "surrogacy assistance allowance benefit", "surrogacy assistance stipend benefit", "surrogacy assistance coverage benefit", "surrogacy assistance benefit provided", "employee surrogacy assistance benefit", "surrogacy assistance benefits", "surrogacy assistance benefit included", "surrogacy assistance benefit package", "includes surrogacy assistance benefit", "free surrogacy assistance benefit", "surrogacy assistance benefit-program", "surrogacy-assistance benefit-program", "surrogacy assistance benefit plan", "surrogacy assistance benefit offered", "surrogacy assistance benefits program", "surrogacy assistance-benefit", "surrogacy-assistance benefit", "surrogacy-assistance-benefit", "surrogacy assistance-benefit program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["surrogacy assistance benefits package", "employee surrogacy assistance benefits", "surrogacy assistance benefits included", "surrogacy-assistance benefits", "surrogacy assistance benefits plan", "surrogacy assistance benefits offered", "includes surrogacy assistance benefits", "free surrogacy assistance benefits", "a surrogacy assistance benefit", "the surrogacy assistance benefit", "(surrogacy assistance benefit)", "surrogacy assistance benefit?", "surrogacy assistance benefit:", "surrogacy\u2013assistance benefit", "a surrogacy assistance benefits", "the surrogacy assistance benefits", "surrogacy assistance benefit available", "surrogacy assistance benefits available", "our surrogacy assistance benefit", "with surrogacy assistance benefit", "surrogacy assistance\u2013benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("surrogacy assistance benefit.").must).toEqual(onlySql);
  expect(post("surrogacy  assistance benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("payroll processing").must).toEqual([...onlySql, { skill: "payroll_processing", level: 2 }]);
  expect(post("financial planning").must).toEqual([...onlySql, { skill: "financial_planning", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

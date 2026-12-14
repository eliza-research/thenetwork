import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["equity package benefit", "equity package benefit program", "equity package provided benefit", "equity package allowance benefit", "equity package stipend benefit", "equity package coverage benefit", "equity package perk benefit program", "equity package access benefit program", "equity package benefit provided", "employee equity package benefit", "equity package benefit program provided", "equity package benefits", "equity package benefit included", "equity package benefit package", "includes equity package benefit", "free equity package benefit", "equity package benefit-program", "equity-package benefit-program", "equity package benefit plan", "equity package benefit offered", "equity package benefits program", "equity package-benefit", "equity-package benefit", "equity-package-benefit", "equity package-benefit program", "equity package benefits package", "employee equity package benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["equity package benefits included", "equity-package benefits", "equity package benefits plan", "equity package benefits offered", "includes equity package benefits", "free equity package benefits", "a equity package benefit", "the equity package benefit", "(equity package benefit)", "equity package benefit?", "equity package benefit:", "equity package benefits program provided", "equity\u2013package benefit", "a equity package benefits", "the equity package benefits", "free equity package benefits program", "includes equity package benefit program", "free equity package benefit program", "equity package benefit available", "equity package benefits available", "employee equity package benefits program", "our equity package benefit", "with equity package benefit", "equity package\u2013benefit", "equity package benefit for employees", "equity package benefits for employees", "equity package benefit for all employees"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("equity package benefit.").must).toEqual(onlySql);
  expect(post("equity  package benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("payroll processing").must).toEqual([...onlySql, { skill: "payroll_processing", level: 2 }]);
  expect(post("financial planning").must).toEqual([...onlySql, { skill: "financial_planning", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

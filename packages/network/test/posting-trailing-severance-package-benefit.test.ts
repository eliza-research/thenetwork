import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["severance package benefit", "severance package benefit program", "severance package provided benefit", "severance package allowance benefit", "severance package stipend benefit", "severance package coverage benefit", "severance package perk benefit program", "severance package access benefit program", "severance package benefit provided", "employee severance package benefit", "severance package benefits", "severance package benefit included", "severance package benefit package", "includes severance package benefit", "free severance package benefit", "severance package benefit-program", "severance-package benefit-program", "severance package benefit plan", "severance package benefit offered", "severance package benefits program", "severance package-benefit", "severance-package benefit", "severance-package-benefit", "severance package-benefit program", "severance package benefits package", "employee severance package benefits", "severance package benefits included", "severance-package benefits", "severance package benefits plan", "severance package benefits offered"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["includes severance package benefits", "free severance package benefits", "a severance package benefit", "the severance package benefit", "(severance package benefit)", "severance package benefit?", "severance package benefit:", "severance\u2013package benefit", "a severance package benefits", "the severance package benefits", "free severance package benefits program", "free severance package benefit program", "severance package benefit available", "severance package benefits available", "our severance package benefit", "with severance package benefit", "severance package\u2013benefit", "severance package benefit for employees", "severance package benefits for employees", "severance package benefit for staff", "severance package benefits for staff", "severance package benefit for all staff", "severance package benefits for all staff", "severance\u2014package benefit", "severance package\u2014benefit", "severance\u2014package benefits", "severance package\u2014benefits", "severance\u2013package benefits", "severance package\u2013benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("severance package benefit.").must).toEqual(onlySql);
  expect(post("severance  package benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("payroll processing").must).toEqual([...onlySql, { skill: "payroll_processing", level: 2 }]);
  expect(post("financial planning").must).toEqual([...onlySql, { skill: "financial_planning", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

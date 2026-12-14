import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["restricted stock benefit", "restricted stock benefit program", "restricted stock provided benefit", "restricted stock allowance benefit", "restricted stock stipend benefit", "restricted stock coverage benefit", "restricted stock perk benefit program", "restricted stock access benefit program", "restricted stock benefit provided", "employee restricted stock benefit", "restricted stock benefits", "restricted stock benefit included", "restricted stock benefit package", "includes restricted stock benefit", "free restricted stock benefit", "restricted stock benefit-program", "restricted-stock benefit-program", "restricted stock benefit plan", "restricted stock benefit offered"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["restricted stock benefits program", "restricted stock-benefit", "restricted-stock benefit", "restricted-stock-benefit", "restricted stock-benefit program", "restricted stock benefits package", "employee restricted stock benefits", "restricted stock benefits included", "restricted-stock benefits", "restricted stock benefits plan", "restricted stock benefits offered", "includes restricted stock benefits", "free restricted stock benefits", "a restricted stock benefit", "the restricted stock benefit", "(restricted stock benefit)", "restricted stock benefit?", "restricted stock benefit:", "restricted\u2013stock benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("restricted stock benefit.").must).toEqual(onlySql);
  expect(post("restricted  stock benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("payroll processing").must).toEqual([...onlySql, { skill: "payroll_processing", level: 2 }]);
  expect(post("financial planning").must).toEqual([...onlySql, { skill: "financial_planning", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

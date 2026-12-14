import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["employee discount benefit", "employee discount benefit program", "employee discount provided benefit", "employee discount allowance benefit", "employee discount stipend benefit", "employee discount coverage benefit", "employee discount perk benefit program", "employee discount access benefit program", "employee discount benefit provided", "employee employee discount benefit", "employee discount benefits", "employee discount benefit included", "employee-discount benefit", "employee-discount benefit program", "employee discount benefit package", "includes employee discount benefit", "free employee discount benefit", "employee discount benefit-program", "employee-discount benefit-program", "employee discount-benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["employee-discount-benefit", "employee discount-benefit program", "employee discount benefit plan", "employee discount benefit offered", "employee discount benefits program", "employee discount benefits package", "employee employee discount benefits", "employee discount benefits included", "employee-discount benefits", "employee discount benefits plan", "employee discount benefits offered", "includes employee discount benefits", "free employee discount benefits", "a employee discount benefit", "the employee discount benefit", "(employee discount benefit)", "employee discount benefit?", "employee discount benefit:", "employee\u2013discount benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("employee discount benefit.").must).toEqual(onlySql);
  expect(post("employee  discount benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("payroll processing").must).toEqual([...onlySql, { skill: "payroll_processing", level: 2 }]);
  expect(post("financial planning").must).toEqual([...onlySql, { skill: "financial_planning", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["monthly bonus benefit", "monthly bonus benefit program", "monthly bonus provided benefit", "monthly bonus allowance benefit", "monthly bonus stipend benefit", "monthly bonus coverage benefit", "monthly bonus perk benefit program", "monthly bonus access benefit program", "monthly bonus benefit provided", "employee monthly bonus benefit", "monthly bonus benefit program provided", "monthly bonus benefits", "monthly bonus benefit included", "monthly bonus benefit package", "includes monthly bonus benefit", "free monthly bonus benefit", "monthly bonus benefit-program", "monthly-bonus benefit-program", "monthly bonus benefit plan", "monthly bonus benefit offered"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["monthly bonus benefits program", "monthly bonus-benefit", "monthly-bonus benefit", "monthly-bonus-benefit", "monthly bonus-benefit program", "monthly bonus benefits package", "employee monthly bonus benefits", "monthly bonus benefits included", "monthly-bonus benefits", "monthly bonus benefits plan", "monthly bonus benefits offered", "includes monthly bonus benefits", "free monthly bonus benefits", "a monthly bonus benefit", "the monthly bonus benefit", "(monthly bonus benefit)", "monthly bonus benefit?", "monthly bonus benefit:", "monthly bonus benefits program provided", "monthly\u2013bonus benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("monthly bonus benefit.").must).toEqual(onlySql);
  expect(post("monthly  bonus benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("payroll processing").must).toEqual([...onlySql, { skill: "payroll_processing", level: 2 }]);
  expect(post("financial planning").must).toEqual([...onlySql, { skill: "financial_planning", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

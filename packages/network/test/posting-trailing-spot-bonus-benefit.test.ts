import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["spot bonus benefit", "spot bonus benefit program", "spot bonus provided benefit", "spot bonus allowance benefit", "spot bonus stipend benefit", "spot bonus coverage benefit", "spot bonus perk benefit program", "spot bonus access benefit program", "spot bonus benefit provided", "employee spot bonus benefit", "spot bonus benefit program provided", "spot bonus benefits", "spot bonus benefit included", "spot bonus benefit package", "includes spot bonus benefit", "free spot bonus benefit", "spot bonus benefit-program", "spot-bonus benefit-program", "spot bonus benefit plan", "spot bonus benefit offered"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["spot bonus benefits program", "spot bonus-benefit", "spot-bonus benefit", "spot-bonus-benefit", "spot bonus-benefit program", "spot bonus benefits package", "employee spot bonus benefits", "spot bonus benefits included", "spot-bonus benefits", "spot bonus benefits plan", "spot bonus benefits offered", "includes spot bonus benefits", "free spot bonus benefits", "a spot bonus benefit", "the spot bonus benefit", "(spot bonus benefit)", "spot bonus benefit?", "spot bonus benefit:", "spot bonus benefits program provided", "spot\u2013bonus benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("spot bonus benefit.").must).toEqual(onlySql);
  expect(post("spot  bonus benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("payroll processing").must).toEqual([...onlySql, { skill: "payroll_processing", level: 2 }]);
  expect(post("financial planning").must).toEqual([...onlySql, { skill: "financial_planning", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

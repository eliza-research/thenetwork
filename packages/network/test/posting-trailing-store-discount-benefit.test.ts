import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["store discount benefit", "store discount benefit program", "store discount provided benefit", "store discount allowance benefit", "store discount stipend benefit", "store discount coverage benefit", "store discount perk benefit program", "store discount access benefit program", "store discount benefit provided", "employee store discount benefit", "store discount benefit program provided", "store discount benefits", "store discount benefit included", "store-discount benefit", "store-discount benefit program", "store discount benefit package", "includes store discount benefit", "free store discount benefit", "store discount benefit-program", "store-discount benefit-program", "store discount-benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["store-discount-benefit", "store discount-benefit program", "store discount benefit plan", "store discount benefit offered", "store discount benefits program", "store discount benefits package", "employee store discount benefits", "store discount benefits included", "store-discount benefits", "store discount benefits plan", "store discount benefits offered", "includes store discount benefits", "free store discount benefits", "a store discount benefit", "the store discount benefit", "(store discount benefit)", "store discount benefit?", "store discount benefit:", "store discount benefits program provided", "store\u2013discount benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("store discount benefit.").must).toEqual(onlySql);
  expect(post("store  discount benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("payroll processing").must).toEqual([...onlySql, { skill: "payroll_processing", level: 2 }]);
  expect(post("financial planning").must).toEqual([...onlySql, { skill: "financial_planning", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["merchandise discount benefit", "merchandise discount benefit program", "merchandise discount provided benefit", "merchandise discount allowance benefit", "merchandise discount stipend benefit", "merchandise discount coverage benefit", "merchandise discount benefit provided", "employee merchandise discount benefit", "merchandise discount benefits", "merchandise discount benefit included", "merchandise-discount benefit", "merchandise-discount benefit program", "merchandise discount benefit package", "includes merchandise discount benefit", "free merchandise discount benefit", "merchandise discount benefit-program", "merchandise-discount benefit-program", "merchandise discount-benefit", "merchandise-discount-benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["merchandise discount-benefit program", "merchandise discount benefit plan", "merchandise discount benefit offered", "merchandise discount benefits program", "merchandise discount benefits package", "employee merchandise discount benefits", "merchandise discount benefits included", "merchandise-discount benefits", "merchandise discount benefits plan", "merchandise discount benefits offered", "includes merchandise discount benefits", "free merchandise discount benefits", "a merchandise discount benefit", "the merchandise discount benefit", "(merchandise discount benefit)", "merchandise discount benefit?", "merchandise discount benefit:", "merchandise\u2013discount benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("merchandise discount benefit.").must).toEqual(onlySql);
  expect(post("merchandise  discount benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("payroll processing").must).toEqual([...onlySql, { skill: "payroll_processing", level: 2 }]);
  expect(post("financial planning").must).toEqual([...onlySql, { skill: "financial_planning", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

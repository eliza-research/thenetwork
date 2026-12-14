import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["staff discount benefit", "staff discount benefit program", "staff discount provided benefit", "staff discount allowance benefit", "staff discount stipend benefit", "staff discount coverage benefit", "staff discount perk benefit program", "staff discount access benefit program", "staff discount benefit provided", "employee staff discount benefit", "staff discount benefit program provided", "staff discount benefits", "staff discount benefit included", "staff-discount benefit", "staff-discount benefit program", "staff discount benefit package", "includes staff discount benefit", "free staff discount benefit", "staff discount benefit-program", "staff-discount benefit-program", "staff discount-benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["staff-discount-benefit", "staff discount-benefit program", "staff discount benefit plan", "staff discount benefit offered", "staff discount benefits program", "staff discount benefits package", "employee staff discount benefits", "staff discount benefits included", "staff-discount benefits", "staff discount benefits plan", "staff discount benefits offered", "includes staff discount benefits", "free staff discount benefits", "a staff discount benefit", "the staff discount benefit", "(staff discount benefit)", "staff discount benefit?", "staff discount benefit:", "staff discount benefits program provided", "staff\u2013discount benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("staff discount benefit.").must).toEqual(onlySql);
  expect(post("staff  discount benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("payroll processing").must).toEqual([...onlySql, { skill: "payroll_processing", level: 2 }]);
  expect(post("financial planning").must).toEqual([...onlySql, { skill: "financial_planning", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

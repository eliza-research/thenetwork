import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["utility discount benefit", "utility discount benefit program", "utility discount provided benefit", "utility discount allowance benefit", "utility discount stipend benefit", "utility discount coverage benefit", "utility discount perk benefit program", "utility discount access benefit program", "utility discount benefit provided", "employee utility discount benefit", "utility discount benefits", "utility discount benefit included", "utility discount benefit package", "includes utility discount benefit", "free utility discount benefit", "utility discount benefit-program", "utility-discount benefit-program", "utility discount benefit plan", "utility discount benefit offered", "utility discount benefits program", "utility discount-benefit", "utility-discount benefit", "utility-discount-benefit", "utility discount-benefit program", "utility discount benefits package", "employee utility discount benefits", "utility discount benefits included", "utility-discount benefits", "utility discount benefits plan", "utility discount benefits offered", "includes utility discount benefits", "free utility discount benefits", "a utility discount benefit", "the utility discount benefit", "(utility discount benefit)", "utility discount benefit?", "utility discount benefit:", "utility\u2013discount benefit", "a utility discount benefits", "the utility discount benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["free utility discount benefits program", "free utility discount benefit program", "utility discount benefit available", "utility discount benefits available", "our utility discount benefit", "with utility discount benefit", "utility discount\u2013benefit", "utility discount benefit for employees", "utility discount benefits for employees", "utility discount benefit for staff", "utility discount benefits for staff", "utility discount benefit for all staff", "utility discount benefits for all staff", "utility\u2014discount benefit", "utility discount\u2014benefit", "utility\u2014discount benefits", "utility discount\u2014benefits", "utility\u2013discount benefits", "utility discount\u2013benefits", "utility discount-benefits", "utility-discount-benefits", "utility discount-benefits program", "utility-discount benefits program", "utility discount benefit for all employees", "utility discount benefits for all employees", "utility-discount benefit program", "utility-discount benefit plan", "utility-discount benefits plan", "utility discount benefit programs", "utility discount benefits programs", "utility discount benefits-program", "utility\u2013discount benefit program", "utility\u2014discount benefit program", "a utility discount benefit program", "the utility discount benefit program", "a utility discount benefits program", "utility\u2013discount\u2013benefit", "utility\u2013discount\u2013benefits", "utility\u2014discount\u2014benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("utility discount benefit.").must).toEqual(onlySql);
  expect(post("utility  discount benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("payroll processing").must).toEqual([...onlySql, { skill: "payroll_processing", level: 2 }]);
  expect(post("financial planning").must).toEqual([...onlySql, { skill: "financial_planning", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

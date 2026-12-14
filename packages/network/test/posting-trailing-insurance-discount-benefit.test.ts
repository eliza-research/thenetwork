import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["insurance discount benefit", "insurance discount benefit program", "insurance discount provided benefit", "insurance discount allowance benefit", "insurance discount stipend benefit", "insurance discount coverage benefit", "insurance discount perk benefit program", "insurance discount benefit provided", "employee insurance discount benefit", "insurance discount benefits", "insurance discount benefit included", "insurance discount benefit package", "includes insurance discount benefit", "free insurance discount benefit", "insurance discount benefit-program", "insurance-discount benefit-program", "insurance discount benefit plan", "insurance discount benefit offered", "insurance discount benefits program", "insurance discount-benefit", "insurance-discount benefit", "insurance-discount-benefit", "insurance discount-benefit program", "insurance discount benefits package", "employee insurance discount benefits", "insurance discount benefits included", "insurance-discount benefits", "insurance discount benefits plan", "insurance discount benefits offered", "includes insurance discount benefits", "free insurance discount benefits", "a insurance discount benefit", "the insurance discount benefit", "(insurance discount benefit)", "insurance discount benefit?", "insurance discount benefit:", "insurance\u2013discount benefit", "a insurance discount benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["the insurance discount benefits", "free insurance discount benefits program", "free insurance discount benefit program", "insurance discount benefit available", "insurance discount benefits available", "our insurance discount benefit", "with insurance discount benefit", "insurance discount\u2013benefit", "insurance discount benefit for employees", "insurance discount benefit for staff", "insurance discount benefits for staff", "insurance discount benefit for all staff", "insurance\u2014discount benefit", "insurance discount\u2014benefit", "insurance\u2014discount benefits", "insurance discount\u2014benefits", "insurance\u2013discount benefits", "insurance discount\u2013benefits", "insurance discount-benefits", "insurance-discount-benefits", "insurance discount-benefits program", "insurance-discount benefits program", "insurance discount benefit for all employees", "insurance discount benefits for all employees", "insurance-discount benefit program", "insurance-discount benefit plan", "insurance-discount benefits plan", "insurance discount benefit programs", "insurance discount benefits programs", "insurance discount benefits-program", "insurance\u2013discount benefit program", "insurance\u2014discount benefit program", "a insurance discount benefit program", "the insurance discount benefit program", "a insurance discount benefits program", "insurance\u2013discount\u2013benefit", "insurance\u2013discount\u2013benefits", "insurance\u2014discount\u2014benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("insurance discount benefit.").must).toEqual(onlySql);
  expect(post("insurance  discount benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("payroll processing").must).toEqual([...onlySql, { skill: "payroll_processing", level: 2 }]);
  expect(post("financial planning").must).toEqual([...onlySql, { skill: "financial_planning", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["banking discount benefit", "banking discount benefit program", "banking discount provided benefit", "banking discount allowance benefit", "banking discount stipend benefit", "banking discount coverage benefit", "banking discount perk benefit program", "banking discount access benefit program", "banking discount benefit provided", "employee banking discount benefit", "banking discount benefits", "banking discount benefit included", "banking discount benefit package", "includes banking discount benefit", "free banking discount benefit", "banking discount benefit-program", "banking-discount benefit-program", "banking discount benefit plan", "banking discount benefit offered", "banking discount benefits program", "banking discount-benefit", "banking-discount benefit", "banking-discount-benefit", "banking discount-benefit program", "banking discount benefits package", "employee banking discount benefits", "banking discount benefits included", "banking-discount benefits", "banking discount benefits plan", "banking discount benefits offered", "includes banking discount benefits", "free banking discount benefits", "a banking discount benefit", "the banking discount benefit", "(banking discount benefit)", "banking discount benefit?", "banking discount benefit:", "banking\u2013discount benefit", "a banking discount benefits", "the banking discount benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["free banking discount benefits program", "free banking discount benefit program", "banking discount benefit available", "banking discount benefits available", "our banking discount benefit", "with banking discount benefit", "banking discount\u2013benefit", "banking discount benefit for employees", "banking discount benefits for employees", "banking discount benefit for staff", "banking discount benefits for staff", "banking discount benefit for all staff", "banking discount benefits for all staff", "banking\u2014discount benefit", "banking discount\u2014benefit", "banking\u2014discount benefits", "banking discount\u2014benefits", "banking\u2013discount benefits", "banking discount\u2013benefits", "banking discount-benefits", "banking-discount-benefits", "banking discount-benefits program", "banking-discount benefits program", "banking discount benefit for all employees", "banking discount benefits for all employees", "banking-discount benefit program", "banking-discount benefit plan", "banking-discount benefits plan", "banking discount benefit programs", "banking discount benefits programs", "banking discount benefits-program", "banking\u2013discount benefit program", "banking\u2014discount benefit program", "a banking discount benefit program", "the banking discount benefit program", "a banking discount benefits program", "banking\u2013discount\u2013benefit", "banking\u2013discount\u2013benefits", "banking\u2014discount\u2014benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("banking discount benefit.").must).toEqual(onlySql);
  expect(post("banking  discount benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("payroll processing").must).toEqual([...onlySql, { skill: "payroll_processing", level: 2 }]);
  expect(post("financial planning").must).toEqual([...onlySql, { skill: "financial_planning", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

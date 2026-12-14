import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["tax discount benefit", "tax discount benefit program", "tax discount provided benefit", "tax discount allowance benefit", "tax discount stipend benefit", "tax discount coverage benefit", "tax discount perk benefit program", "tax discount access benefit program", "tax discount benefit provided", "employee tax discount benefit", "tax discount benefit program provided", "tax discount benefits", "tax discount benefit included", "tax discount benefit package", "includes tax discount benefit", "free tax discount benefit", "tax discount benefit-program", "tax-discount benefit-program", "tax discount benefit plan", "tax discount benefit offered", "tax discount benefits program", "tax discount-benefit", "tax-discount benefit", "tax-discount-benefit", "tax discount-benefit program", "tax discount benefits package", "employee tax discount benefits", "tax discount benefits included", "tax-discount benefits", "tax discount benefits plan", "tax discount benefits offered", "includes tax discount benefits", "free tax discount benefits", "a tax discount benefit", "the tax discount benefit", "(tax discount benefit)", "tax discount benefit?", "tax discount benefit:", "tax discount benefits program provided", "tax\u2013discount benefit", "a tax discount benefits", "the tax discount benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["free tax discount benefits program", "includes tax discount benefit program", "free tax discount benefit program", "tax discount benefit available", "tax discount benefits available", "employee tax discount benefits program", "our tax discount benefit", "with tax discount benefit", "tax discount\u2013benefit", "tax discount benefit for employees", "tax discount benefits for employees", "tax discount benefit for all employees", "tax discount benefits for all employees", "tax discount benefit for staff", "tax discount benefits for staff", "tax discount benefit for all staff", "tax discount benefits for all staff", "tax\u2014discount benefit", "tax discount\u2014benefit", "tax\u2014discount benefits", "tax discount\u2014benefits", "tax\u2013discount benefits", "tax discount\u2013benefits", "tax discount-benefits", "tax-discount-benefits", "tax discount-benefits program", "tax-discount benefits program", "tax-discount benefit program", "tax-discount benefit plan", "tax-discount benefits plan", "tax discount benefit programs", "tax discount benefits programs", "tax discount benefits-program", "tax\u2013discount benefit program", "tax\u2014discount benefit program", "a tax discount benefit program", "the tax discount benefit program", "a tax discount benefits program", "tax\u2013discount\u2013benefit", "tax\u2013discount\u2013benefits", "tax\u2014discount\u2014benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("tax discount benefit.").must).toEqual(onlySql);
  expect(post("tax  discount benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("payroll processing").must).toEqual([...onlySql, { skill: "payroll_processing", level: 2 }]);
  expect(post("financial planning").must).toEqual([...onlySql, { skill: "financial_planning", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["partner discount benefit", "partner discount benefit program", "partner discount provided benefit", "partner discount allowance benefit", "partner discount stipend benefit", "partner discount coverage benefit", "partner discount perk benefit program", "partner discount access benefit program", "partner discount benefit provided", "employee partner discount benefit", "partner discount benefits", "partner discount benefit included", "partner discount benefit package", "includes partner discount benefit", "free partner discount benefit", "partner discount benefit-program", "partner-discount benefit-program", "partner discount benefit plan", "partner discount benefit offered", "partner discount benefits program", "partner discount-benefit", "partner-discount benefit", "partner-discount-benefit", "partner discount-benefit program", "partner discount benefits package", "employee partner discount benefits", "partner discount benefits included", "partner-discount benefits", "partner discount benefits plan", "partner discount benefits offered", "includes partner discount benefits", "free partner discount benefits", "a partner discount benefit", "the partner discount benefit", "(partner discount benefit)", "partner discount benefit?", "partner discount benefit:", "partner\u2013discount benefit", "a partner discount benefits", "the partner discount benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["free partner discount benefits program", "free partner discount benefit program", "partner discount benefit available", "partner discount benefits available", "our partner discount benefit", "with partner discount benefit", "partner discount\u2013benefit", "partner discount benefit for employees", "partner discount benefits for employees", "partner discount benefit for staff", "partner discount benefits for staff", "partner discount benefit for all staff", "partner discount benefits for all staff", "partner\u2014discount benefit", "partner discount\u2014benefit", "partner\u2014discount benefits", "partner discount\u2014benefits", "partner\u2013discount benefits", "partner discount\u2013benefits", "partner discount-benefits", "partner-discount-benefits", "partner discount-benefits program", "partner-discount benefits program", "partner discount benefit for all employees", "partner discount benefits for all employees", "partner-discount benefit program", "partner-discount benefit plan", "partner-discount benefits plan", "partner discount benefit programs", "partner discount benefits programs", "partner discount benefits-program", "partner\u2013discount benefit program", "partner\u2014discount benefit program", "a partner discount benefit program", "the partner discount benefit program", "a partner discount benefits program", "partner\u2013discount\u2013benefit", "partner\u2013discount\u2013benefits", "partner\u2014discount\u2014benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("partner discount benefit.").must).toEqual(onlySql);
  expect(post("partner  discount benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("payroll processing").must).toEqual([...onlySql, { skill: "payroll_processing", level: 2 }]);
  expect(post("financial planning").must).toEqual([...onlySql, { skill: "financial_planning", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

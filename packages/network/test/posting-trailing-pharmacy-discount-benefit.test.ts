import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["pharmacy discount benefit", "pharmacy discount benefit program", "pharmacy discount provided benefit", "pharmacy discount allowance benefit", "pharmacy discount stipend benefit", "pharmacy discount coverage benefit", "pharmacy discount perk benefit program", "pharmacy discount access benefit program", "pharmacy discount benefit provided", "employee pharmacy discount benefit", "pharmacy discount benefits", "pharmacy discount benefit included", "pharmacy discount benefit package", "includes pharmacy discount benefit", "free pharmacy discount benefit", "pharmacy discount benefit-program", "pharmacy-discount benefit-program", "pharmacy discount benefit plan", "pharmacy discount benefit offered", "pharmacy discount benefits program", "pharmacy discount-benefit", "pharmacy-discount benefit", "pharmacy-discount-benefit", "pharmacy discount-benefit program", "pharmacy discount benefits package", "employee pharmacy discount benefits", "pharmacy discount benefits included", "pharmacy-discount benefits", "pharmacy discount benefits plan", "pharmacy discount benefits offered", "includes pharmacy discount benefits", "free pharmacy discount benefits", "a pharmacy discount benefit", "the pharmacy discount benefit", "(pharmacy discount benefit)", "pharmacy discount benefit?", "pharmacy discount benefit:", "pharmacy\u2013discount benefit", "a pharmacy discount benefits", "the pharmacy discount benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["free pharmacy discount benefits program", "free pharmacy discount benefit program", "pharmacy discount benefit available", "pharmacy discount benefits available", "our pharmacy discount benefit", "with pharmacy discount benefit", "pharmacy discount\u2013benefit", "pharmacy discount benefit for employees", "pharmacy discount benefits for employees", "pharmacy discount benefit for staff", "pharmacy discount benefits for staff", "pharmacy discount benefit for all staff", "pharmacy discount benefits for all staff", "pharmacy\u2014discount benefit", "pharmacy discount\u2014benefit", "pharmacy\u2014discount benefits", "pharmacy discount\u2014benefits", "pharmacy\u2013discount benefits", "pharmacy discount\u2013benefits", "pharmacy discount-benefits", "pharmacy-discount-benefits", "pharmacy discount-benefits program", "pharmacy-discount benefits program", "pharmacy discount benefit for all employees", "pharmacy discount benefits for all employees", "pharmacy-discount benefit program", "pharmacy-discount benefit plan", "pharmacy-discount benefits plan", "pharmacy discount benefit programs", "pharmacy discount benefits programs", "pharmacy discount benefits-program", "pharmacy\u2013discount benefit program", "pharmacy\u2014discount benefit program", "a pharmacy discount benefit program", "the pharmacy discount benefit program", "a pharmacy discount benefits program", "pharmacy\u2013discount\u2013benefit", "pharmacy\u2013discount\u2013benefits", "pharmacy\u2014discount\u2014benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("pharmacy discount benefit.").must).toEqual(onlySql);
  expect(post("pharmacy  discount benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("patient services").must).toEqual([...onlySql, { skill: "patient_services", level: 2 }]);
  expect(post("health coaching").must).toEqual([...onlySql, { skill: "health_coaching", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

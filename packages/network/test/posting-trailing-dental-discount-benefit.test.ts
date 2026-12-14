import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["dental discount benefit", "dental discount benefit program", "dental discount provided benefit", "dental discount allowance benefit", "dental discount stipend benefit", "dental discount coverage benefit", "dental discount perk benefit program", "dental discount access benefit program", "dental discount benefit provided", "employee dental discount benefit", "dental discount benefit program provided", "dental discount benefits", "dental discount benefit included", "dental discount benefit package", "includes dental discount benefit", "free dental discount benefit", "dental discount benefit-program", "dental-discount benefit-program", "dental discount benefit plan", "dental discount benefit offered", "dental discount benefits program", "dental discount-benefit", "dental-discount benefit", "dental-discount-benefit", "dental discount-benefit program", "dental discount benefits package", "employee dental discount benefits", "dental discount benefits included", "dental-discount benefits", "dental discount benefits plan", "dental discount benefits offered", "includes dental discount benefits", "free dental discount benefits", "a dental discount benefit", "the dental discount benefit", "(dental discount benefit)", "dental discount benefit?", "dental discount benefit:", "dental\u2013discount benefit", "a dental discount benefits", "the dental discount benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["free dental discount benefits program", "includes dental discount benefit program", "free dental discount benefit program", "dental discount benefit available", "dental discount benefits available", "our dental discount benefit", "with dental discount benefit", "dental discount\u2013benefit", "dental discount benefit for employees", "dental discount benefits for employees", "dental discount benefit for staff", "dental discount benefits for staff", "dental discount benefit for all staff", "dental discount benefits for all staff", "dental\u2014discount benefit", "dental discount\u2014benefit", "dental\u2014discount benefits", "dental discount\u2014benefits", "dental\u2013discount benefits", "dental discount\u2013benefits", "dental discount-benefits", "dental-discount-benefits", "dental discount-benefits program", "dental-discount benefits program", "dental discount benefit for all employees", "dental discount benefits for all employees", "dental-discount benefit program", "dental-discount benefit plan", "dental-discount benefits plan", "dental discount benefit programs", "dental discount benefits programs", "dental discount benefits-program", "dental\u2013discount benefit program", "dental\u2014discount benefit program", "a dental discount benefit program", "the dental discount benefit program", "a dental discount benefits program", "dental\u2013discount\u2013benefit", "dental\u2013discount\u2013benefits", "dental\u2014discount\u2014benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("dental discount benefit.").must).toEqual(onlySql);
  expect(post("dental  discount benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("patient services").must).toEqual([...onlySql, { skill: "patient_services", level: 2 }]);
  expect(post("health coaching").must).toEqual([...onlySql, { skill: "health_coaching", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

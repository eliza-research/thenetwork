import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["mri scan benefit", "mri scan benefit program", "mri scan provided benefit", "mri scan allowance benefit", "mri scan stipend benefit", "mri scan coverage benefit", "mri scan perk benefit program", "mri scan access benefit program", "mri scan benefit provided", "employee mri scan benefit", "mri scan benefit program provided", "mri scan benefits", "mri scan benefit included", "mri scan benefit package", "includes mri scan benefit", "free mri scan benefit", "mri scan benefit-program", "mri-scan benefit-program", "mri scan benefit plan", "mri scan benefit offered", "mri scan benefits program", "mri scan-benefit", "mri-scan benefit", "mri-scan-benefit", "mri scan-benefit program", "mri scan benefits package", "employee mri scan benefits", "mri scan benefits included", "mri-scan benefits", "mri scan benefits plan", "mri scan benefits offered", "includes mri scan benefits", "free mri scan benefits", "a mri scan benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["the mri scan benefit", "(mri scan benefit)", "mri scan benefit?", "mri scan benefit:", "mri scan benefits program provided", "mri\u2013scan benefit", "a mri scan benefits", "the mri scan benefits", "free mri scan benefits program", "includes mri scan benefit program", "free mri scan benefit program", "mri scan benefit available", "mri scan benefits available", "employee mri scan benefits program", "our mri scan benefit", "with mri scan benefit", "mri scan\u2013benefit", "mri scan benefit for employees", "mri scan benefits for employees", "mri scan benefit for all employees", "mri scan benefits for all employees", "mri scan benefit for staff", "mri scan benefits for staff", "mri scan benefit for all staff", "mri scan benefits for all staff", "mri\u2014scan benefit", "mri scan\u2014benefit", "mri\u2014scan benefits", "mri scan\u2014benefits", "mri\u2013scan benefits", "mri scan\u2013benefits", "mri scan-benefits", "mri-scan-benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("mri scan benefit.").must).toEqual(onlySql);
  expect(post("mri  scan benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("patient services").must).toEqual([...onlySql, { skill: "patient_services", level: 2 }]);
  expect(post("health coaching").must).toEqual([...onlySql, { skill: "health_coaching", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

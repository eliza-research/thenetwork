import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["therapy discount benefit", "therapy discount benefit program", "therapy discount provided benefit", "therapy discount allowance benefit", "therapy discount stipend benefit", "therapy discount coverage benefit", "therapy discount perk benefit program", "therapy discount access benefit program", "therapy discount benefit provided", "employee therapy discount benefit", "therapy discount benefits", "therapy discount benefit included", "therapy discount benefit package", "includes therapy discount benefit", "free therapy discount benefit", "therapy discount benefit-program", "therapy-discount benefit-program", "therapy discount benefit plan", "therapy discount benefit offered", "therapy discount benefits program", "therapy discount-benefit", "therapy-discount benefit", "therapy-discount-benefit", "therapy discount-benefit program", "therapy discount benefits package", "employee therapy discount benefits", "therapy discount benefits included", "therapy-discount benefits", "therapy discount benefits plan", "therapy discount benefits offered", "includes therapy discount benefits", "free therapy discount benefits", "a therapy discount benefit", "the therapy discount benefit", "(therapy discount benefit)", "therapy discount benefit?", "therapy discount benefit:", "therapy\u2013discount benefit", "a therapy discount benefits", "the therapy discount benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["free therapy discount benefits program", "free therapy discount benefit program", "therapy discount benefit available", "therapy discount benefits available", "our therapy discount benefit", "with therapy discount benefit", "therapy discount\u2013benefit", "therapy discount benefit for employees", "therapy discount benefits for employees", "therapy discount benefit for staff", "therapy discount benefits for staff", "therapy discount benefit for all staff", "therapy discount benefits for all staff", "therapy\u2014discount benefit", "therapy discount\u2014benefit", "therapy\u2014discount benefits", "therapy discount\u2014benefits", "therapy\u2013discount benefits", "therapy discount\u2013benefits", "therapy discount-benefits", "therapy-discount-benefits", "therapy discount-benefits program", "therapy-discount benefits program", "therapy discount benefit for all employees", "therapy discount benefits for all employees", "therapy-discount benefit program", "therapy-discount benefit plan", "therapy-discount benefits plan", "therapy discount benefit programs", "therapy discount benefits programs", "therapy discount benefits-program", "therapy\u2013discount benefit program", "therapy\u2014discount benefit program", "a therapy discount benefit program", "the therapy discount benefit program", "a therapy discount benefits program", "therapy\u2013discount\u2013benefit", "therapy\u2013discount\u2013benefits", "therapy\u2014discount\u2014benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("therapy discount benefit.").must).toEqual(onlySql);
  expect(post("therapy  discount benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("patient services").must).toEqual([...onlySql, { skill: "patient_services", level: 2 }]);
  expect(post("health coaching").must).toEqual([...onlySql, { skill: "health_coaching", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

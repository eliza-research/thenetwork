import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["vision discount benefit", "vision discount benefit program", "vision discount provided benefit", "vision discount allowance benefit", "vision discount stipend benefit", "vision discount coverage benefit", "vision discount perk benefit program", "vision discount access benefit program", "vision discount benefit provided", "employee vision discount benefit", "vision discount benefit program provided", "vision discount benefits", "vision discount benefit included", "vision discount benefit package", "includes vision discount benefit", "free vision discount benefit", "vision discount benefit-program", "vision-discount benefit-program", "vision discount benefit plan", "vision discount benefit offered", "vision discount benefits program", "vision discount-benefit", "vision-discount benefit", "vision-discount-benefit", "vision discount-benefit program", "vision discount benefits package", "employee vision discount benefits", "vision discount benefits included", "vision-discount benefits", "vision discount benefits plan", "vision discount benefits offered", "includes vision discount benefits", "free vision discount benefits", "a vision discount benefit", "the vision discount benefit", "(vision discount benefit)", "vision discount benefit?", "vision discount benefit:", "vision\u2013discount benefit", "a vision discount benefits", "the vision discount benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["free vision discount benefits program", "includes vision discount benefit program", "free vision discount benefit program", "vision discount benefit available", "vision discount benefits available", "our vision discount benefit", "with vision discount benefit", "vision discount\u2013benefit", "vision discount benefit for employees", "vision discount benefits for employees", "vision discount benefit for staff", "vision discount benefits for staff", "vision discount benefit for all staff", "vision discount benefits for all staff", "vision\u2014discount benefit", "vision discount\u2014benefit", "vision\u2014discount benefits", "vision discount\u2014benefits", "vision\u2013discount benefits", "vision discount\u2013benefits", "vision discount-benefits", "vision-discount-benefits", "vision discount-benefits program", "vision-discount benefits program", "vision discount benefit for all employees", "vision discount benefits for all employees", "vision-discount benefit program", "vision-discount benefit plan", "vision-discount benefits plan", "vision discount benefit programs", "vision discount benefits programs", "vision discount benefits-program", "vision\u2013discount benefit program", "vision\u2014discount benefit program", "a vision discount benefit program", "the vision discount benefit program", "a vision discount benefits program", "vision\u2013discount\u2013benefit", "vision\u2013discount\u2013benefits", "vision\u2014discount\u2014benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("vision discount benefit.").must).toEqual(onlySql);
  expect(post("vision  discount benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("patient services").must).toEqual([...onlySql, { skill: "patient_services", level: 2 }]);
  expect(post("health coaching").must).toEqual([...onlySql, { skill: "health_coaching", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

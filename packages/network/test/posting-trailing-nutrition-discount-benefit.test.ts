import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["nutrition discount benefit", "nutrition discount benefit program", "nutrition discount provided benefit", "nutrition discount allowance benefit", "nutrition discount stipend benefit", "nutrition discount coverage benefit", "nutrition discount perk benefit program", "nutrition discount benefit provided", "employee nutrition discount benefit", "nutrition discount benefits", "nutrition discount benefit included", "nutrition discount benefit package", "includes nutrition discount benefit", "free nutrition discount benefit", "nutrition discount benefit-program", "nutrition-discount benefit-program", "nutrition discount benefit plan", "nutrition discount benefit offered", "nutrition discount benefits program", "nutrition discount-benefit", "nutrition-discount benefit", "nutrition-discount-benefit", "nutrition discount-benefit program", "nutrition discount benefits package", "employee nutrition discount benefits", "nutrition discount benefits included", "nutrition-discount benefits", "nutrition discount benefits plan", "nutrition discount benefits offered", "includes nutrition discount benefits", "free nutrition discount benefits", "a nutrition discount benefit", "the nutrition discount benefit", "(nutrition discount benefit)", "nutrition discount benefit?", "nutrition discount benefit:", "nutrition\u2013discount benefit", "a nutrition discount benefits", "the nutrition discount benefits", "free nutrition discount benefits program", "including nutrition discount benefit", "including nutrition discount benefits", "includes a nutrition discount benefit", "includes the nutrition discount benefit", "including a nutrition discount benefit", "including the nutrition discount benefit", "your nutrition discount benefit", "nutrition discount benefit packages", "nutrition discount benefit plans", "nutrition discount benefits packages", "nutrition discount benefits plans", "nutrition discount benefit for everyone", "nutrition discount benefits for everyone", "nutrition discount benefit for members", "nutrition discount benefit for workers", "nutrition\u2014discount\u2014benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["free nutrition discount benefit program", "nutrition discount benefit available", "nutrition discount benefits available", "our nutrition discount benefit", "with nutrition discount benefit", "nutrition discount\u2013benefit", "nutrition discount benefit for employees", "nutrition discount benefit for staff", "nutrition discount benefits for staff", "nutrition discount benefit for all staff", "nutrition\u2014discount benefit", "nutrition discount\u2014benefit", "nutrition\u2014discount benefits", "nutrition discount\u2014benefits", "nutrition\u2013discount benefits", "nutrition discount\u2013benefits", "nutrition discount-benefits", "nutrition-discount-benefits", "nutrition discount-benefits program", "nutrition-discount benefits program", "nutrition discount benefit for all employees", "nutrition discount benefits for all employees", "nutrition-discount benefit program", "nutrition-discount benefit plan", "nutrition-discount benefits plan", "nutrition discount benefit programs", "nutrition discount benefits programs", "nutrition discount benefits-program", "nutrition\u2013discount benefit program", "nutrition\u2014discount benefit program", "a nutrition discount benefit program", "the nutrition discount benefit program", "a nutrition discount benefits program", "nutrition\u2013discount\u2013benefit", "nutrition\u2013discount\u2013benefits", "nutrition\u2014discount\u2014benefit", "nutrition discount benefit for team", "nutrition discount benefits for team", "nutrition discount benefit for the team", "nutrition discount benefits for the team"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("nutrition discount benefit.").must).toEqual(onlySql);
  expect(post("nutrition  discount benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("patient services").must).toEqual([...onlySql, { skill: "patient_services", level: 2 }]);
  expect(post("health coaching").must).toEqual([...onlySql, { skill: "health_coaching", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

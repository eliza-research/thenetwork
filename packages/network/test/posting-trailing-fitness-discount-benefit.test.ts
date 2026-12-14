import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["fitness discount benefit", "fitness discount benefit program", "fitness discount provided benefit", "fitness discount allowance benefit", "fitness discount stipend benefit", "fitness discount coverage benefit", "fitness discount perk benefit program", "fitness discount access benefit program", "fitness discount benefit provided", "employee fitness discount benefit", "fitness discount benefits", "fitness discount benefit included", "fitness discount benefit package", "includes fitness discount benefit", "free fitness discount benefit", "fitness discount benefit-program", "fitness-discount benefit-program", "fitness discount benefit plan", "fitness discount benefit offered", "fitness discount benefits program", "fitness discount-benefit", "fitness-discount benefit", "fitness-discount-benefit", "fitness discount-benefit program", "fitness discount benefits package", "employee fitness discount benefits", "fitness discount benefits included", "fitness-discount benefits", "fitness discount benefits plan", "fitness discount benefits offered", "includes fitness discount benefits", "free fitness discount benefits", "a fitness discount benefit", "the fitness discount benefit", "(fitness discount benefit)", "fitness discount benefit?", "fitness discount benefit:", "fitness\u2013discount benefit", "a fitness discount benefits", "the fitness discount benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["free fitness discount benefits program", "free fitness discount benefit program", "fitness discount benefit available", "fitness discount benefits available", "our fitness discount benefit", "with fitness discount benefit", "fitness discount\u2013benefit", "fitness discount benefit for employees", "fitness discount benefits for employees", "fitness discount benefit for staff", "fitness discount benefits for staff", "fitness discount benefit for all staff", "fitness discount benefits for all staff", "fitness\u2014discount benefit", "fitness discount\u2014benefit", "fitness\u2014discount benefits", "fitness discount\u2014benefits", "fitness\u2013discount benefits", "fitness discount\u2013benefits", "fitness discount-benefits", "fitness-discount-benefits", "fitness discount-benefits program", "fitness-discount benefits program", "fitness discount benefit for all employees", "fitness discount benefits for all employees", "fitness-discount benefit program", "fitness-discount benefit plan", "fitness-discount benefits plan", "fitness discount benefit programs", "fitness discount benefits programs", "fitness discount benefits-program", "fitness\u2013discount benefit program", "fitness\u2014discount benefit program", "a fitness discount benefit program", "the fitness discount benefit program", "a fitness discount benefits program", "fitness\u2013discount\u2013benefit", "fitness\u2013discount\u2013benefits", "fitness\u2014discount\u2014benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("fitness discount benefit.").must).toEqual(onlySql);
  expect(post("fitness  discount benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("fitness coaching").must).toEqual([...onlySql, { skill: "fitness_coaching", level: 2 }]);
  expect(post("wellness coaching").must).toEqual([...onlySql, { skill: "wellness_coaching", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

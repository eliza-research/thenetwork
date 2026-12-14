import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["gym discount benefit", "gym discount benefit program", "gym discount provided benefit", "gym discount allowance benefit", "gym discount stipend benefit", "gym discount coverage benefit", "gym discount perk benefit program", "gym discount access benefit program", "gym discount benefit provided", "employee gym discount benefit", "gym discount benefit program provided", "gym discount benefits", "gym discount benefit included", "gym discount benefit package", "includes gym discount benefit", "free gym discount benefit", "gym discount benefit-program", "gym-discount benefit-program", "gym discount benefit plan", "gym discount benefit offered", "gym discount benefits program", "gym discount-benefit", "gym-discount benefit", "gym-discount-benefit", "gym discount-benefit program", "gym discount benefits package", "employee gym discount benefits", "gym discount benefits included", "gym-discount benefits", "gym discount benefits plan", "gym discount benefits offered", "includes gym discount benefits", "free gym discount benefits", "a gym discount benefit", "the gym discount benefit", "(gym discount benefit)", "gym discount benefit?", "gym discount benefit:", "gym discount benefits program provided", "gym\u2013discount benefit", "a gym discount benefits", "the gym discount benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["free gym discount benefits program", "includes gym discount benefit program", "free gym discount benefit program", "gym discount benefit available", "gym discount benefits available", "employee gym discount benefits program", "our gym discount benefit", "with gym discount benefit", "gym discount\u2013benefit", "gym discount benefit for employees", "gym discount benefits for employees", "gym discount benefit for all employees", "gym discount benefits for all employees", "gym discount benefit for staff", "gym discount benefits for staff", "gym discount benefit for all staff", "gym discount benefits for all staff", "gym\u2014discount benefit", "gym discount\u2014benefit", "gym\u2014discount benefits", "gym discount\u2014benefits", "gym\u2013discount benefits", "gym discount\u2013benefits", "gym discount-benefits", "gym-discount-benefits", "gym discount-benefits program", "gym-discount benefits program", "gym-discount benefit program", "gym-discount benefit plan", "gym-discount benefits plan", "gym discount benefit programs", "gym discount benefits programs", "gym discount benefits-program", "gym\u2013discount benefit program", "gym\u2014discount benefit program", "a gym discount benefit program", "the gym discount benefit program", "a gym discount benefits program", "gym\u2013discount\u2013benefit", "gym\u2013discount\u2013benefits", "gym\u2014discount\u2014benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("gym discount benefit.").must).toEqual(onlySql);
  expect(post("gym  discount benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("fitness coaching").must).toEqual([...onlySql, { skill: "fitness_coaching", level: 2 }]);
  expect(post("wellness coaching").must).toEqual([...onlySql, { skill: "wellness_coaching", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

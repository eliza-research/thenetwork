import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["gym discounts benefit", "gym discounts benefit program", "gym discounts provided benefit", "gym discounts allowance benefit", "gym discounts stipend benefit", "gym discounts coverage benefit", "gym discounts perk benefit program", "gym discounts access benefit program", "gym discounts benefit provided", "employee gym discounts benefit", "gym discounts benefit program provided", "gym discounts benefits", "gym discounts benefit included", "gym discounts benefit package", "includes gym discounts benefit", "free gym discounts benefit", "gym discounts benefit-program", "gym-discounts benefit-program", "gym discounts benefit plan", "gym discounts benefit offered", "gym discounts benefits program", "gym discounts-benefit", "gym-discounts benefit", "gym-discounts-benefit", "gym discounts-benefit program", "gym discounts benefits package", "employee gym discounts benefits", "gym discounts benefits included", "gym-discounts benefits", "gym discounts benefits plan", "gym discounts benefits offered"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["includes gym discounts benefits", "free gym discounts benefits", "a gym discounts benefit", "the gym discounts benefit", "(gym discounts benefit)", "gym discounts benefit?", "gym discounts benefit:", "gym discounts benefits program provided", "gym\u2013discounts benefit", "a gym discounts benefits", "the gym discounts benefits", "free gym discounts benefits program", "includes gym discounts benefit program", "free gym discounts benefit program", "gym discounts benefit available", "gym discounts benefits available", "employee gym discounts benefits program", "our gym discounts benefit", "with gym discounts benefit", "gym discounts\u2013benefit", "gym discounts benefit for employees", "gym discounts benefits for employees", "gym discounts benefit for all employees", "gym discounts benefits for all employees", "gym discounts benefit for staff", "gym discounts benefits for staff", "gym discounts benefit for all staff", "gym discounts benefits for all staff", "gym\u2014discounts benefit", "gym discounts\u2014benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("gym discounts benefit.").must).toEqual(onlySql);
  expect(post("gym  discounts benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("fitness coaching").must).toEqual([...onlySql, { skill: "fitness_coaching", level: 2 }]);
  expect(post("wellness coaching").must).toEqual([...onlySql, { skill: "wellness_coaching", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

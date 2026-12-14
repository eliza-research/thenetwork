import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["meal discount benefit", "meal discount benefit program", "meal discount provided benefit", "meal discount allowance benefit", "meal discount stipend benefit", "meal discount coverage benefit", "meal discount perk benefit program", "meal discount access benefit program", "meal discount benefit provided", "employee meal discount benefit", "meal discount benefit program provided", "meal discount benefits", "meal discount benefit included", "meal discount benefit package", "includes meal discount benefit", "free meal discount benefit", "meal discount benefit-program", "meal-discount benefit-program", "meal discount benefit plan", "meal discount benefit offered", "meal discount benefits program", "meal discount-benefit", "meal-discount benefit", "meal-discount-benefit", "meal discount-benefit program", "meal discount benefits package", "employee meal discount benefits", "meal discount benefits included", "meal-discount benefits", "meal discount benefits plan", "meal discount benefits offered", "includes meal discount benefits", "free meal discount benefits", "a meal discount benefit", "the meal discount benefit", "(meal discount benefit)", "meal discount benefit?", "meal discount benefit:", "meal discount benefits program provided", "meal\u2013discount benefit", "a meal discount benefits", "the meal discount benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["free meal discount benefits program", "includes meal discount benefit program", "free meal discount benefit program", "meal discount benefit available", "meal discount benefits available", "employee meal discount benefits program", "our meal discount benefit", "with meal discount benefit", "meal discount\u2013benefit", "meal discount benefit for employees", "meal discount benefits for employees", "meal discount benefit for all employees", "meal discount benefits for all employees", "meal discount benefit for staff", "meal discount benefits for staff", "meal discount benefit for all staff", "meal discount benefits for all staff", "meal\u2014discount benefit", "meal discount\u2014benefit", "meal\u2014discount benefits", "meal discount\u2014benefits", "meal\u2013discount benefits", "meal discount\u2013benefits", "meal discount-benefits", "meal-discount-benefits", "meal discount-benefits program", "meal-discount benefits program", "meal-discount benefit program", "meal-discount benefit plan", "meal-discount benefits plan", "meal discount benefit programs", "meal discount benefits programs", "meal discount benefits-program", "meal\u2013discount benefit program", "meal\u2014discount benefit program", "a meal discount benefit program", "the meal discount benefit program", "a meal discount benefits program", "meal\u2013discount\u2013benefit", "meal\u2013discount\u2013benefits", "meal\u2014discount\u2014benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("meal discount benefit.").must).toEqual(onlySql);
  expect(post("meal  discount benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("catering operations").must).toEqual([...onlySql, { skill: "catering_operations", level: 2 }]);
  expect(post("food service").must).toEqual([...onlySql, { skill: "food_service", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

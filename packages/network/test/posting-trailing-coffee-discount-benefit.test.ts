import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["coffee discount benefit", "coffee discount benefit program", "coffee discount provided benefit", "coffee discount allowance benefit", "coffee discount stipend benefit", "coffee discount coverage benefit", "coffee discount perk benefit program", "coffee discount access benefit program", "coffee discount benefit provided", "employee coffee discount benefit", "coffee discount benefit program provided", "coffee discount benefits", "coffee discount benefit included", "coffee discount benefit package", "includes coffee discount benefit", "free coffee discount benefit", "coffee discount benefit-program", "coffee-discount benefit-program", "coffee discount benefit plan", "coffee discount benefit offered", "coffee discount benefits program", "coffee discount-benefit", "coffee-discount benefit", "coffee-discount-benefit", "coffee discount-benefit program", "coffee discount benefits package", "employee coffee discount benefits", "coffee discount benefits included", "coffee-discount benefits", "coffee discount benefits plan", "coffee discount benefits offered", "includes coffee discount benefits", "free coffee discount benefits", "a coffee discount benefit", "the coffee discount benefit", "(coffee discount benefit)", "coffee discount benefit?", "coffee discount benefit:", "coffee\u2013discount benefit", "a coffee discount benefits", "the coffee discount benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["free coffee discount benefits program", "includes coffee discount benefit program", "free coffee discount benefit program", "coffee discount benefit available", "coffee discount benefits available", "our coffee discount benefit", "with coffee discount benefit", "coffee discount\u2013benefit", "coffee discount benefit for employees", "coffee discount benefits for employees", "coffee discount benefit for staff", "coffee discount benefits for staff", "coffee discount benefit for all staff", "coffee discount benefits for all staff", "coffee\u2014discount benefit", "coffee discount\u2014benefit", "coffee\u2014discount benefits", "coffee discount\u2014benefits", "coffee\u2013discount benefits", "coffee discount\u2013benefits", "coffee discount-benefits", "coffee-discount-benefits", "coffee discount-benefits program", "coffee-discount benefits program", "coffee discount benefit for all employees", "coffee discount benefits for all employees", "coffee-discount benefit program", "coffee-discount benefit plan", "coffee-discount benefits plan", "coffee discount benefit programs", "coffee discount benefits programs", "coffee discount benefits-program", "coffee\u2013discount benefit program", "coffee\u2014discount benefit program", "a coffee discount benefit program", "the coffee discount benefit program", "a coffee discount benefits program", "coffee\u2013discount\u2013benefit", "coffee\u2013discount\u2013benefits", "coffee\u2014discount\u2014benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("coffee discount benefit.").must).toEqual(onlySql);
  expect(post("coffee  discount benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("catering operations").must).toEqual([...onlySql, { skill: "catering_operations", level: 2 }]);
  expect(post("food service").must).toEqual([...onlySql, { skill: "food_service", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["water cooler benefit", "water cooler benefit program", "water cooler provided benefit", "water cooler allowance benefit", "water cooler stipend benefit", "water cooler coverage benefit", "water cooler perk benefit program", "water cooler access benefit program", "water cooler benefit provided", "employee water cooler benefit", "water cooler benefit program provided", "water cooler benefits", "water cooler benefit included", "water cooler benefit package", "includes water cooler benefit", "free water cooler benefit", "water cooler benefit-program", "water-cooler benefit-program", "water cooler benefit plan", "water cooler benefit offered", "water cooler benefits program", "water cooler-benefit", "water-cooler benefit", "water-cooler-benefit", "water cooler-benefit program", "water cooler benefits package", "employee water cooler benefits", "water cooler benefits included", "water-cooler benefits", "water cooler benefits plan", "water cooler benefits offered", "includes water cooler benefits", "free water cooler benefits", "a water cooler benefit", "water-cooler benefit program", "water-cooler benefit plan", "water-cooler benefits plan", "water cooler benefit programs", "water cooler benefits programs", "water cooler benefits-program", "water\u2013cooler benefit program", "water\u2014cooler benefit program", "a water cooler benefit program", "the water cooler benefit program", "a water cooler benefits program", "water\u2013cooler\u2013benefit", "water\u2013cooler\u2013benefits", "water\u2014cooler\u2014benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["the water cooler benefit", "(water cooler benefit)", "water cooler benefit?", "water cooler benefit:", "water cooler benefits program provided", "water\u2013cooler benefit", "a water cooler benefits", "the water cooler benefits", "free water cooler benefits program", "includes water cooler benefit program", "free water cooler benefit program", "water cooler benefit available", "water cooler benefits available", "employee water cooler benefits program", "our water cooler benefit", "with water cooler benefit", "water cooler\u2013benefit", "water cooler benefit for employees", "water cooler benefits for employees", "water cooler benefit for all employees", "water cooler benefits for all employees", "water cooler benefit for staff", "water cooler benefits for staff", "water cooler benefit for all staff", "water cooler benefits for all staff", "water\u2014cooler benefit", "water cooler\u2014benefit", "water\u2014cooler benefits", "water cooler\u2014benefits", "water\u2013cooler benefits", "water cooler\u2013benefits", "water cooler-benefits", "water-cooler-benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("water cooler benefit.").must).toEqual(onlySql);
  expect(post("water  cooler benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("catering operations").must).toEqual([...onlySql, { skill: "catering_operations", level: 2 }]);
  expect(post("food service").must).toEqual([...onlySql, { skill: "food_service", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

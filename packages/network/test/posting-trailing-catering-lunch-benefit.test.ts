import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["catering lunch benefit", "catering lunch benefit program", "catering lunch provided benefit", "catering lunch allowance benefit", "catering lunch stipend benefit", "catering lunch coverage benefit", "catering lunch perk benefit program", "catering lunch access benefit program", "catering lunch benefit provided", "employee catering lunch benefit", "catering lunch benefit program provided", "catering lunch benefits", "catering lunch benefit included", "catering lunch benefit package", "includes catering lunch benefit", "free catering lunch benefit", "catering lunch benefit-program", "catering-lunch benefit-program", "catering lunch benefit plan", "catering lunch benefit offered", "catering lunch benefits program", "catering lunch-benefit", "catering-lunch benefit", "catering-lunch-benefit", "catering lunch-benefit program", "catering lunch benefits package", "employee catering lunch benefits", "catering lunch benefits included", "catering-lunch benefits", "catering lunch benefits plan", "catering lunch benefits offered", "includes catering lunch benefits", "free catering lunch benefits", "a catering lunch benefit", "the catering lunch benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["(catering lunch benefit)", "catering lunch benefit?", "catering lunch benefit:", "catering lunch benefits program provided", "catering\u2013lunch benefit", "a catering lunch benefits", "the catering lunch benefits", "free catering lunch benefits program", "includes catering lunch benefit program", "free catering lunch benefit program", "catering lunch benefit available", "catering lunch benefits available", "employee catering lunch benefits program", "our catering lunch benefit", "with catering lunch benefit", "catering lunch\u2013benefit", "catering lunch benefit for employees", "catering lunch benefits for employees", "catering lunch benefit for all employees", "catering lunch benefit for staff", "catering lunch benefits for staff", "catering lunch benefit for all staff", "catering lunch benefits for all staff", "catering\u2014lunch benefit", "catering lunch\u2014benefit", "catering\u2014lunch benefits", "catering lunch\u2014benefits", "catering\u2013lunch benefits", "catering lunch\u2013benefits", "catering lunch-benefits", "catering-lunch-benefits", "catering lunch-benefits program", "catering-lunch benefits program", "catering lunch benefits for all employees"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("catering lunch benefit.").must).toEqual(onlySql);
  expect(post("catering  lunch benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("catering operations").must).toEqual([...onlySql, { skill: "catering_operations", level: 2 }]);
  expect(post("food service").must).toEqual([...onlySql, { skill: "food_service", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

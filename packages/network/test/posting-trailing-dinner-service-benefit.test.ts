import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["dinner service benefit", "dinner service benefit program", "dinner service provided benefit", "dinner service allowance benefit", "dinner service stipend benefit", "dinner service coverage benefit", "dinner service perk benefit program", "dinner service access benefit program", "dinner service benefit provided", "employee dinner service benefit", "dinner service benefit program provided", "dinner service benefits", "dinner service benefit included", "dinner service benefit package", "includes dinner service benefit", "free dinner service benefit", "dinner service benefit-program", "dinner-service benefit-program", "dinner service benefit plan", "dinner service benefit offered", "dinner service benefits program", "dinner service-benefit", "dinner-service benefit", "dinner-service-benefit", "dinner service-benefit program", "dinner service benefits package", "employee dinner service benefits", "dinner service benefits included", "dinner-service benefits", "dinner service benefits plan", "dinner service benefits offered", "includes dinner service benefits", "free dinner service benefits", "dinner-service benefit program", "dinner-service benefit plan", "dinner-service benefits plan", "dinner service benefit programs", "dinner service benefits programs", "dinner service benefits-program", "dinner\u2013service benefit program", "dinner\u2014service benefit program", "a dinner service benefit program", "the dinner service benefit program", "a dinner service benefits program", "dinner\u2013service\u2013benefit", "dinner\u2013service\u2013benefits", "dinner\u2014service\u2014benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["a dinner service benefit", "the dinner service benefit", "(dinner service benefit)", "dinner service benefit?", "dinner service benefit:", "dinner service benefits program provided", "dinner\u2013service benefit", "a dinner service benefits", "the dinner service benefits", "free dinner service benefits program", "includes dinner service benefit program", "free dinner service benefit program", "dinner service benefit available", "dinner service benefits available", "employee dinner service benefits program", "our dinner service benefit", "with dinner service benefit", "dinner service\u2013benefit", "dinner service benefit for employees", "dinner service benefits for employees", "dinner service benefit for all employees", "dinner service benefit for staff", "dinner service benefits for staff", "dinner service benefit for all staff", "dinner service benefits for all staff", "dinner\u2014service benefit", "dinner service\u2014benefit", "dinner\u2014service benefits", "dinner service\u2014benefits", "dinner\u2013service benefits", "dinner service\u2013benefits", "dinner service-benefits", "dinner-service-benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("dinner service benefit.").must).toEqual(onlySql);
  expect(post("dinner  service benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("catering operations").must).toEqual([...onlySql, { skill: "catering_operations", level: 2 }]);
  expect(post("food service").must).toEqual([...onlySql, { skill: "food_service", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

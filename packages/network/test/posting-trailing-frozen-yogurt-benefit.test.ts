import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["frozen yogurt benefit", "frozen yogurt benefit program", "frozen yogurt provided benefit", "frozen yogurt allowance benefit", "frozen yogurt stipend benefit", "frozen yogurt coverage benefit", "frozen yogurt perk benefit program", "frozen yogurt access benefit program", "frozen yogurt benefit provided", "employee frozen yogurt benefit", "frozen yogurt benefit program provided", "frozen yogurt benefits", "frozen yogurt benefit included", "frozen yogurt benefit package", "includes frozen yogurt benefit", "free frozen yogurt benefit", "frozen yogurt benefit-program", "frozen-yogurt benefit-program", "frozen yogurt benefit plan", "frozen yogurt benefit offered", "frozen yogurt benefits program", "frozen yogurt-benefit", "frozen-yogurt benefit", "frozen-yogurt-benefit", "frozen yogurt-benefit program", "frozen yogurt benefits package", "employee frozen yogurt benefits", "frozen yogurt benefits included", "frozen-yogurt benefits", "frozen yogurt benefits plan", "frozen yogurt benefits offered", "includes frozen yogurt benefits", "free frozen yogurt benefits", "a frozen yogurt benefit", "frozen-yogurt benefit program", "frozen-yogurt benefit plan", "frozen-yogurt benefits plan", "frozen yogurt benefit programs", "frozen yogurt benefits programs", "frozen yogurt benefits-program", "frozen\u2013yogurt benefit program", "frozen\u2014yogurt benefit program", "a frozen yogurt benefit program", "the frozen yogurt benefit program", "a frozen yogurt benefits program", "frozen\u2013yogurt\u2013benefit", "frozen\u2013yogurt\u2013benefits", "frozen\u2014yogurt\u2014benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["the frozen yogurt benefit", "(frozen yogurt benefit)", "frozen yogurt benefit?", "frozen yogurt benefit:", "frozen yogurt benefits program provided", "frozen\u2013yogurt benefit", "a frozen yogurt benefits", "the frozen yogurt benefits", "free frozen yogurt benefits program", "includes frozen yogurt benefit program", "free frozen yogurt benefit program", "frozen yogurt benefit available", "frozen yogurt benefits available", "employee frozen yogurt benefits program", "our frozen yogurt benefit", "with frozen yogurt benefit", "frozen yogurt\u2013benefit", "frozen yogurt benefit for employees", "frozen yogurt benefits for employees", "frozen yogurt benefit for all employees", "frozen yogurt benefits for all employees", "frozen yogurt benefit for staff", "frozen yogurt benefits for staff", "frozen yogurt benefit for all staff", "frozen yogurt benefits for all staff", "frozen\u2014yogurt benefit", "frozen yogurt\u2014benefit", "frozen\u2014yogurt benefits", "frozen yogurt\u2014benefits", "frozen\u2013yogurt benefits", "frozen yogurt\u2013benefits", "frozen yogurt-benefits", "frozen-yogurt-benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("frozen yogurt benefit.").must).toEqual(onlySql);
  expect(post("frozen  yogurt benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("catering operations").must).toEqual([...onlySql, { skill: "catering_operations", level: 2 }]);
  expect(post("food service").must).toEqual([...onlySql, { skill: "food_service", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

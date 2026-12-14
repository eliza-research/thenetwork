import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["coffee bar benefit", "coffee bar benefit program", "coffee bar provided benefit", "coffee bar allowance benefit", "coffee bar stipend benefit", "coffee bar coverage benefit", "coffee bar perk benefit program", "coffee bar access benefit program", "coffee bar benefit provided", "employee coffee bar benefit", "coffee bar benefit program provided", "coffee bar benefits", "coffee bar benefit included", "coffee bar benefit package", "includes coffee bar benefit", "free coffee bar benefit", "coffee bar benefit-program", "coffee-bar benefit-program", "coffee bar benefit plan", "coffee bar benefit offered", "coffee bar benefits program", "coffee bar-benefit", "coffee-bar benefit", "coffee-bar-benefit", "coffee bar-benefit program", "coffee bar benefits package", "employee coffee bar benefits", "coffee bar benefits included", "coffee-bar benefits", "coffee bar benefits plan", "coffee bar benefits offered", "includes coffee bar benefits", "free coffee bar benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["a coffee bar benefit", "the coffee bar benefit", "(coffee bar benefit)", "coffee bar benefit?", "coffee bar benefit:", "coffee bar benefits program provided", "coffee\u2013bar benefit", "a coffee bar benefits", "the coffee bar benefits", "free coffee bar benefits program", "includes coffee bar benefit program", "free coffee bar benefit program", "coffee bar benefit available", "coffee bar benefits available", "employee coffee bar benefits program", "our coffee bar benefit", "with coffee bar benefit", "coffee bar\u2013benefit", "coffee bar benefit for employees", "coffee bar benefits for employees", "coffee bar benefit for all employees", "coffee bar benefits for all employees", "coffee bar benefit for staff", "coffee bar benefits for staff", "coffee bar benefit for all staff", "coffee bar benefits for all staff", "coffee\u2014bar benefit", "coffee bar\u2014benefit", "coffee\u2014bar benefits", "coffee bar\u2014benefits", "coffee\u2013bar benefits", "coffee bar\u2013benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("coffee bar benefit.").must).toEqual(onlySql);
  expect(post("coffee  bar benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("catering operations").must).toEqual([...onlySql, { skill: "catering_operations", level: 2 }]);
  expect(post("food service").must).toEqual([...onlySql, { skill: "food_service", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

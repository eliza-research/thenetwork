import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["salad bar benefit", "salad bar benefit program", "salad bar provided benefit", "salad bar allowance benefit", "salad bar stipend benefit", "salad bar coverage benefit", "salad bar perk benefit program", "salad bar access benefit program", "salad bar benefit provided", "employee salad bar benefit", "salad bar benefit program provided", "salad bar benefits", "salad bar benefit included", "salad bar benefit package", "includes salad bar benefit", "free salad bar benefit", "salad bar benefit-program", "salad-bar benefit-program", "salad bar benefit plan", "salad bar benefit offered", "salad bar benefits program", "salad bar-benefit", "salad-bar benefit", "salad-bar-benefit", "salad bar-benefit program", "salad bar benefits package", "employee salad bar benefits", "salad bar benefits included", "salad-bar benefits", "salad bar benefits plan", "salad bar benefits offered", "includes salad bar benefits", "free salad bar benefits", "a salad bar benefit", "salad-bar benefit program", "salad-bar benefit plan", "salad-bar benefits plan", "salad bar benefit programs", "salad bar benefits programs", "salad bar benefits-program", "salad\u2013bar benefit program", "salad\u2014bar benefit program", "a salad bar benefit program", "the salad bar benefit program", "a salad bar benefits program", "salad\u2013bar\u2013benefit", "salad\u2013bar\u2013benefits", "salad\u2014bar\u2014benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["the salad bar benefit", "(salad bar benefit)", "salad bar benefit?", "salad bar benefit:", "salad bar benefits program provided", "salad\u2013bar benefit", "a salad bar benefits", "the salad bar benefits", "free salad bar benefits program", "includes salad bar benefit program", "free salad bar benefit program", "salad bar benefit available", "salad bar benefits available", "employee salad bar benefits program", "our salad bar benefit", "with salad bar benefit", "salad bar\u2013benefit", "salad bar benefit for employees", "salad bar benefits for employees", "salad bar benefit for all employees", "salad bar benefits for all employees", "salad bar benefit for staff", "salad bar benefits for staff", "salad bar benefit for all staff", "salad bar benefits for all staff", "salad\u2014bar benefit", "salad bar\u2014benefit", "salad\u2014bar benefits", "salad bar\u2014benefits", "salad\u2013bar benefits", "salad bar\u2013benefits", "salad bar-benefits", "salad-bar-benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("salad bar benefit.").must).toEqual(onlySql);
  expect(post("salad  bar benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("catering operations").must).toEqual([...onlySql, { skill: "catering_operations", level: 2 }]);
  expect(post("food service").must).toEqual([...onlySql, { skill: "food_service", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

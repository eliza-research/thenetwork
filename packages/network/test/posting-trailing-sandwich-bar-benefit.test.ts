import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["sandwich bar benefit", "sandwich bar benefit program", "sandwich bar provided benefit", "sandwich bar allowance benefit", "sandwich bar stipend benefit", "sandwich bar coverage benefit", "sandwich bar perk benefit program", "sandwich bar access benefit program", "sandwich bar benefit provided", "employee sandwich bar benefit", "sandwich bar benefit program provided", "sandwich bar benefits", "sandwich bar benefit included", "sandwich bar benefit package", "includes sandwich bar benefit", "free sandwich bar benefit", "sandwich bar benefit-program", "sandwich-bar benefit-program", "sandwich bar benefit plan", "sandwich bar benefit offered", "sandwich bar benefits program", "sandwich bar-benefit", "sandwich-bar benefit", "sandwich-bar-benefit", "sandwich bar-benefit program", "sandwich bar benefits package", "employee sandwich bar benefits", "sandwich bar benefits included", "sandwich-bar benefits", "sandwich bar benefits plan", "sandwich bar benefits offered", "includes sandwich bar benefits", "free sandwich bar benefits", "a sandwich bar benefit", "sandwich-bar benefit program", "sandwich-bar benefit plan", "sandwich-bar benefits plan", "sandwich bar benefit programs", "sandwich bar benefits programs", "sandwich bar benefits-program", "sandwich\u2013bar benefit program", "sandwich\u2014bar benefit program", "a sandwich bar benefit program", "the sandwich bar benefit program", "a sandwich bar benefits program", "sandwich\u2013bar\u2013benefit", "sandwich\u2013bar\u2013benefits", "sandwich\u2014bar\u2014benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["the sandwich bar benefit", "(sandwich bar benefit)", "sandwich bar benefit?", "sandwich bar benefit:", "sandwich bar benefits program provided", "sandwich\u2013bar benefit", "a sandwich bar benefits", "the sandwich bar benefits", "free sandwich bar benefits program", "includes sandwich bar benefit program", "free sandwich bar benefit program", "sandwich bar benefit available", "sandwich bar benefits available", "employee sandwich bar benefits program", "our sandwich bar benefit", "with sandwich bar benefit", "sandwich bar\u2013benefit", "sandwich bar benefit for employees", "sandwich bar benefits for employees", "sandwich bar benefit for all employees", "sandwich bar benefits for all employees", "sandwich bar benefit for staff", "sandwich bar benefits for staff", "sandwich bar benefit for all staff", "sandwich bar benefits for all staff", "sandwich\u2014bar benefit", "sandwich bar\u2014benefit", "sandwich\u2014bar benefits", "sandwich bar\u2014benefits", "sandwich\u2013bar benefits", "sandwich bar\u2013benefits", "sandwich bar-benefits", "sandwich-bar-benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("sandwich bar benefit.").must).toEqual(onlySql);
  expect(post("sandwich  bar benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("catering operations").must).toEqual([...onlySql, { skill: "catering_operations", level: 2 }]);
  expect(post("food service").must).toEqual([...onlySql, { skill: "food_service", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

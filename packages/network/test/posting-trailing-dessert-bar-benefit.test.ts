import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["dessert bar benefit", "dessert bar benefit program", "dessert bar provided benefit", "dessert bar allowance benefit", "dessert bar stipend benefit", "dessert bar coverage benefit", "dessert bar perk benefit program", "dessert bar access benefit program", "dessert bar benefit provided", "employee dessert bar benefit", "dessert bar benefit program provided", "dessert bar benefits", "dessert bar benefit included", "dessert bar benefit package", "includes dessert bar benefit", "free dessert bar benefit", "dessert bar benefit-program", "dessert-bar benefit-program", "dessert bar benefit plan", "dessert bar benefit offered", "dessert bar benefits program", "dessert bar-benefit", "dessert-bar benefit", "dessert-bar-benefit", "dessert bar-benefit program", "dessert bar benefits package", "employee dessert bar benefits", "dessert bar benefits included", "dessert-bar benefits", "dessert bar benefits plan", "dessert bar benefits offered", "includes dessert bar benefits", "free dessert bar benefits", "a dessert bar benefit", "dessert-bar benefit program", "dessert-bar benefit plan", "dessert-bar benefits plan", "dessert bar benefit programs", "dessert bar benefits programs", "dessert bar benefits-program", "dessert\u2013bar benefit program", "dessert\u2014bar benefit program", "a dessert bar benefit program", "the dessert bar benefit program", "a dessert bar benefits program", "dessert\u2013bar\u2013benefit", "dessert\u2013bar\u2013benefits", "dessert\u2014bar\u2014benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["the dessert bar benefit", "(dessert bar benefit)", "dessert bar benefit?", "dessert bar benefit:", "dessert bar benefits program provided", "dessert\u2013bar benefit", "a dessert bar benefits", "the dessert bar benefits", "free dessert bar benefits program", "includes dessert bar benefit program", "free dessert bar benefit program", "dessert bar benefit available", "dessert bar benefits available", "employee dessert bar benefits program", "our dessert bar benefit", "with dessert bar benefit", "dessert bar\u2013benefit", "dessert bar benefit for employees", "dessert bar benefits for employees", "dessert bar benefit for all employees", "dessert bar benefits for all employees", "dessert bar benefit for staff", "dessert bar benefits for staff", "dessert bar benefit for all staff", "dessert bar benefits for all staff", "dessert\u2014bar benefit", "dessert bar\u2014benefit", "dessert\u2014bar benefits", "dessert bar\u2014benefits", "dessert\u2013bar benefits", "dessert bar\u2013benefits", "dessert bar-benefits", "dessert-bar-benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("dessert bar benefit.").must).toEqual(onlySql);
  expect(post("dessert  bar benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("catering operations").must).toEqual([...onlySql, { skill: "catering_operations", level: 2 }]);
  expect(post("food service").must).toEqual([...onlySql, { skill: "food_service", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

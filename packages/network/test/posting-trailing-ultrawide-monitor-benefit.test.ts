import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["ultrawide monitor benefit", "ultrawide monitor benefit program", "ultrawide monitor provided benefit", "ultrawide monitor allowance benefit", "ultrawide monitor stipend benefit", "ultrawide monitor coverage benefit", "ultrawide monitor perk benefit program", "ultrawide monitor access benefit program", "ultrawide monitor benefit provided", "employee ultrawide monitor benefit", "ultrawide monitor benefits", "ultrawide monitor benefit included", "ultrawide monitor benefit package", "includes ultrawide monitor benefit", "free ultrawide monitor benefit", "ultrawide monitor benefit-program", "ultrawide-monitor benefit-program", "ultrawide monitor benefit plan", "ultrawide monitor benefit offered", "ultrawide monitor benefits program", "ultrawide monitor-benefit", "ultrawide-monitor benefit", "ultrawide-monitor-benefit", "ultrawide monitor-benefit program", "ultrawide monitor benefits package", "employee ultrawide monitor benefits", "ultrawide monitor benefits included", "ultrawide-monitor benefits", "ultrawide monitor benefits plan", "ultrawide monitor benefits offered", "includes ultrawide monitor benefits", "free ultrawide monitor benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["a ultrawide monitor benefit", "the ultrawide monitor benefit", "(ultrawide monitor benefit)", "ultrawide monitor benefit?", "ultrawide monitor benefit:", "ultrawide\u2013monitor benefit", "a ultrawide monitor benefits", "the ultrawide monitor benefits", "free ultrawide monitor benefits program", "free ultrawide monitor benefit program", "ultrawide monitor benefit available", "ultrawide monitor benefits available", "our ultrawide monitor benefit", "with ultrawide monitor benefit", "ultrawide monitor\u2013benefit", "ultrawide monitor benefit for employees", "ultrawide monitor benefits for employees", "ultrawide monitor benefit for staff", "ultrawide monitor benefits for staff", "ultrawide monitor benefit for all staff", "ultrawide monitor benefits for all staff", "ultrawide\u2014monitor benefit", "ultrawide monitor\u2014benefit", "ultrawide\u2014monitor benefits", "ultrawide monitor\u2014benefits", "ultrawide\u2013monitor benefits", "ultrawide monitor\u2013benefits", "ultrawide monitor-benefits", "ultrawide-monitor-benefits", "ultrawide monitor-benefits program", "ultrawide-monitor benefits program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("ultrawide monitor benefit.").must).toEqual(onlySql);
  expect(post("ultrawide  monitor benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("device management").must).toEqual([...onlySql, { skill: "device_management", level: 2 }]);
  expect(post("inventory management").must).toEqual([...onlySql, { skill: "inventory_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

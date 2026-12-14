import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["fruit basket benefit", "fruit basket benefit program", "fruit basket provided benefit", "fruit basket allowance benefit", "fruit basket stipend benefit", "fruit basket coverage benefit", "fruit basket perk benefit program", "fruit basket access benefit program", "fruit basket benefit provided", "employee fruit basket benefit", "fruit basket benefit program provided", "fruit basket benefits", "fruit basket benefit included", "fruit basket benefit package", "includes fruit basket benefit", "free fruit basket benefit", "fruit basket benefit-program", "fruit-basket benefit-program", "fruit basket benefit plan", "fruit basket benefit offered"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["fruit basket benefits program", "fruit basket-benefit", "fruit-basket benefit", "fruit-basket-benefit", "fruit basket-benefit program", "fruit basket benefits package", "employee fruit basket benefits", "fruit basket benefits included", "fruit-basket benefits", "fruit basket benefits plan", "fruit basket benefits offered", "includes fruit basket benefits", "free fruit basket benefits", "a fruit basket benefit", "the fruit basket benefit", "(fruit basket benefit)", "fruit basket benefit?", "fruit basket benefit:", "fruit basket benefits program provided", "fruit\u2013basket benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("fruit basket benefit.").must).toEqual(onlySql);
  expect(post("fruit  basket benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("catering operations").must).toEqual([...onlySql, { skill: "catering_operations", level: 2 }]);
  expect(post("food service").must).toEqual([...onlySql, { skill: "food_service", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

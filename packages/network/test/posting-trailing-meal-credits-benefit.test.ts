import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["meal credits benefit", "meal credits benefit program", "meal credits provided benefit", "meal credits allowance benefit", "meal credits stipend benefit", "meal credits coverage benefit", "meal credits perk benefit program", "meal credits access benefit program", "meal credits benefit provided", "employee meal credits benefit", "meal credits benefit program provided", "meal credits benefits", "meal credits benefit included", "meal credits benefit package", "includes meal credits benefit", "free meal credits benefit", "meal credits benefit-program", "meal-credits benefit-program", "meal credits benefit plan", "meal credits benefit offered", "meal credits benefits program", "meal credits-benefit", "meal-credits benefit", "meal-credits-benefit", "meal credits-benefit program", "meal credits benefits package", "employee meal credits benefits", "meal credits benefits included"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["meal-credits benefits", "meal credits benefits plan", "meal credits benefits offered", "includes meal credits benefits", "free meal credits benefits", "a meal credits benefit", "the meal credits benefit", "(meal credits benefit)", "meal credits benefit?", "meal credits benefit:", "meal credits benefits program provided", "meal\u2013credits benefit", "a meal credits benefits", "the meal credits benefits", "free meal credits benefits program", "includes meal credits benefit program", "free meal credits benefit program", "meal credits benefit available", "meal credits benefits available", "employee meal credits benefits program", "our meal credits benefit", "with meal credits benefit", "meal credits\u2013benefit", "meal credits benefit for employees", "meal credits benefits for employees", "meal credits benefit for all employees", "meal credits benefits for all employees"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("meal credits benefit.").must).toEqual(onlySql);
  expect(post("meal  credits benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("catering operations").must).toEqual([...onlySql, { skill: "catering_operations", level: 2 }]);
  expect(post("food service").must).toEqual([...onlySql, { skill: "food_service", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["meal stipend benefit", "meal stipend benefit program", "meal stipend provided benefit", "meal stipend allowance benefit", "meal stipend stipend benefit", "meal stipend coverage benefit", "meal stipend perk benefit program", "meal stipend access benefit program", "meal stipend benefit provided", "employee meal stipend benefit", "meal stipend benefit program provided", "meal stipend benefits", "meal stipend benefit included", "meal stipend benefit package", "includes meal stipend benefit", "free meal stipend benefit", "meal stipend benefit-program", "meal-stipend benefit-program", "meal stipend benefit plan", "meal stipend benefit offered", "meal stipend benefits program", "meal stipend-benefit", "meal-stipend benefit", "meal-stipend-benefit", "meal stipend-benefit program", "meal stipend benefits package"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["employee meal stipend benefits", "meal stipend benefits included", "meal-stipend benefits", "meal stipend benefits plan", "meal stipend benefits offered", "includes meal stipend benefits", "free meal stipend benefits", "a meal stipend benefit", "the meal stipend benefit", "(meal stipend benefit)", "meal stipend benefit?", "meal stipend benefit:", "meal stipend benefits program provided", "meal\u2013stipend benefit", "a meal stipend benefits", "the meal stipend benefits", "free meal stipend benefits program", "includes meal stipend benefit program", "free meal stipend benefit program", "meal stipend benefit available", "meal stipend benefits available", "employee meal stipend benefits program", "our meal stipend benefit", "with meal stipend benefit", "meal stipend\u2013benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("meal stipend benefit.").must).toEqual(onlySql);
  expect(post("meal  stipend benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("catering operations").must).toEqual([...onlySql, { skill: "catering_operations", level: 2 }]);
  expect(post("food service").must).toEqual([...onlySql, { skill: "food_service", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

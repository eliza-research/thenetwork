import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["food credits benefit", "food credits benefit program", "food credits provided benefit", "food credits allowance benefit", "food credits stipend benefit", "food credits coverage benefit", "food credits perk benefit program", "food credits access benefit program", "food credits benefit provided", "employee food credits benefit", "food credits benefit program provided", "food credits benefits", "food credits benefit included", "food credits benefit package", "includes food credits benefit", "free food credits benefit", "food credits benefit-program", "food-credits benefit-program", "food credits benefit plan", "food credits benefit offered", "food credits benefits program", "food credits-benefit", "food-credits benefit", "food-credits-benefit", "food credits-benefit program", "food credits benefits package", "employee food credits benefits", "food credits benefits included"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["food-credits benefits", "food credits benefits plan", "food credits benefits offered", "includes food credits benefits", "free food credits benefits", "a food credits benefit", "the food credits benefit", "(food credits benefit)", "food credits benefit?", "food credits benefit:", "food credits benefits program provided", "food\u2013credits benefit", "a food credits benefits", "the food credits benefits", "free food credits benefits program", "includes food credits benefit program", "free food credits benefit program", "food credits benefit available", "food credits benefits available", "employee food credits benefits program", "our food credits benefit", "with food credits benefit", "food credits\u2013benefit", "food credits benefit for employees", "food credits benefits for employees", "food credits benefit for all employees", "food credits benefits for all employees"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("food credits benefit.").must).toEqual(onlySql);
  expect(post("food  credits benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("catering operations").must).toEqual([...onlySql, { skill: "catering_operations", level: 2 }]);
  expect(post("food service").must).toEqual([...onlySql, { skill: "food_service", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

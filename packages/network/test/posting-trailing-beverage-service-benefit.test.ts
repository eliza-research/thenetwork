import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["beverage service benefit", "beverage service benefit program", "beverage service provided benefit", "beverage service allowance benefit", "beverage service stipend benefit", "beverage service coverage benefit", "beverage service perk benefit program", "beverage service access benefit program", "beverage service benefit provided", "employee beverage service benefit", "beverage service benefits", "beverage service benefit included", "beverage-service benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["beverage-service benefit program", "beverage service benefit package", "includes beverage service benefit", "free beverage service benefit", "beverage service benefit-program", "beverage-service benefit-program", "beverage service-benefit", "beverage-service-benefit", "beverage service-benefit program", "beverage service benefit plan", "beverage service benefit offered", "beverage service benefits program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("beverage service benefit.").must).toEqual(onlySql);
  expect(post("beverage  service benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("catering operations").must).toEqual([...onlySql, { skill: "catering_operations", level: 2 }]);
  expect(post("food service").must).toEqual([...onlySql, { skill: "food_service", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

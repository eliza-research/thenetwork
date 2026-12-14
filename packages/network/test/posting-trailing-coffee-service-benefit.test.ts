import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["coffee service benefit", "coffee service benefit program", "coffee service provided benefit", "coffee service allowance benefit", "coffee service stipend benefit", "coffee service coverage benefit", "coffee service perk benefit program", "coffee service access benefit program", "coffee service benefit provided", "employee coffee service benefit", "coffee service benefit program provided", "coffee service benefits", "coffee service benefit included"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["coffee-service benefit", "coffee-service benefit program", "coffee service benefit package", "includes coffee service benefit", "free coffee service benefit", "coffee service benefit-program", "coffee-service benefit-program", "coffee service-benefit", "coffee-service-benefit", "coffee service-benefit program", "coffee service benefit plan", "coffee service benefit offered", "coffee service benefits program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("coffee service benefit.").must).toEqual(onlySql);
  expect(post("coffee  service benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("catering operations").must).toEqual([...onlySql, { skill: "catering_operations", level: 2 }]);
  expect(post("food service").must).toEqual([...onlySql, { skill: "food_service", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

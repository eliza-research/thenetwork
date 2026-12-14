import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["snack service benefit", "snack service benefit program", "snack service provided benefit", "snack service allowance benefit", "snack service stipend benefit", "snack service coverage benefit", "snack service perk benefit program", "snack service access benefit program", "snack service benefit provided", "employee snack service benefit", "snack service benefit program provided", "snack service benefits", "snack service benefit included"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["snack-service benefit", "snack-service benefit program", "snack service benefit package", "includes snack service benefit", "free snack service benefit", "snack service benefit-program", "snack-service benefit-program", "snack service-benefit", "snack-service-benefit", "snack service-benefit program", "snack service benefit plan", "snack service benefit offered", "snack service benefits program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("snack service benefit.").must).toEqual(onlySql);
  expect(post("snack  service benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("catering operations").must).toEqual([...onlySql, { skill: "catering_operations", level: 2 }]);
  expect(post("food service").must).toEqual([...onlySql, { skill: "food_service", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

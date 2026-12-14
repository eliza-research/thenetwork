import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["snack wall benefit", "snack wall benefit program", "snack wall provided benefit", "snack wall allowance benefit", "snack wall stipend benefit", "snack wall coverage benefit", "snack wall perk benefit program", "snack wall access benefit program", "snack wall benefit provided", "employee snack wall benefit", "snack wall benefit program provided", "snack wall benefits", "snack wall benefit included", "snack wall benefit package", "includes snack wall benefit", "free snack wall benefit", "snack wall benefit-program", "snack-wall benefit-program", "snack wall benefit plan", "snack wall benefit offered", "snack wall benefits program", "snack wall-benefit", "snack-wall benefit", "snack-wall-benefit", "snack wall-benefit program", "snack wall benefits package", "employee snack wall benefits", "snack wall benefits included"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["snack-wall benefits", "snack wall benefits plan", "snack wall benefits offered", "includes snack wall benefits", "free snack wall benefits", "a snack wall benefit", "the snack wall benefit", "(snack wall benefit)", "snack wall benefit?", "snack wall benefit:", "snack wall benefits program provided", "snack\u2013wall benefit", "a snack wall benefits", "the snack wall benefits", "free snack wall benefits program", "includes snack wall benefit program", "free snack wall benefit program", "snack wall benefit available", "snack wall benefits available", "employee snack wall benefits program", "our snack wall benefit", "with snack wall benefit", "snack wall\u2013benefit", "snack wall benefit for employees", "snack wall benefits for employees", "snack wall benefit for all employees", "snack wall benefits for all employees"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("snack wall benefit.").must).toEqual(onlySql);
  expect(post("snack  wall benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("catering operations").must).toEqual([...onlySql, { skill: "catering_operations", level: 2 }]);
  expect(post("food service").must).toEqual([...onlySql, { skill: "food_service", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

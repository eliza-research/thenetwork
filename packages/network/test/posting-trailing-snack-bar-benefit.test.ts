import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["snack bar benefit", "snack bar benefit program", "snack bar provided benefit", "snack bar allowance benefit", "snack bar stipend benefit", "snack bar coverage benefit", "snack bar perk benefit program", "snack bar access benefit program", "snack bar benefit provided", "employee snack bar benefit", "snack bar benefit program provided", "snack bar benefits", "snack bar benefit included", "snack bar benefit package", "includes snack bar benefit", "free snack bar benefit", "snack bar benefit-program", "snack-bar benefit-program", "snack bar benefit plan", "snack bar benefit offered", "snack bar benefits program", "snack bar-benefit", "snack-bar benefit", "snack-bar-benefit", "snack bar-benefit program", "snack bar benefits package", "employee snack bar benefits", "snack bar benefits included"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["snack-bar benefits", "snack bar benefits plan", "snack bar benefits offered", "includes snack bar benefits", "free snack bar benefits", "a snack bar benefit", "the snack bar benefit", "(snack bar benefit)", "snack bar benefit?", "snack bar benefit:", "snack bar benefits program provided", "snack\u2013bar benefit", "a snack bar benefits", "the snack bar benefits", "free snack bar benefits program", "includes snack bar benefit program", "free snack bar benefit program", "snack bar benefit available", "snack bar benefits available", "employee snack bar benefits program", "our snack bar benefit", "with snack bar benefit", "snack bar\u2013benefit", "snack bar benefit for employees", "snack bar benefits for employees", "snack bar benefit for all employees", "snack bar benefits for all employees"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("snack bar benefit.").must).toEqual(onlySql);
  expect(post("snack  bar benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("catering operations").must).toEqual([...onlySql, { skill: "catering_operations", level: 2 }]);
  expect(post("food service").must).toEqual([...onlySql, { skill: "food_service", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

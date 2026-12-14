import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["juice bar benefit", "juice bar benefit program", "juice bar provided benefit", "juice bar allowance benefit", "juice bar stipend benefit", "juice bar coverage benefit", "juice bar perk benefit program", "juice bar access benefit program", "juice bar benefit provided", "employee juice bar benefit", "juice bar benefit program provided", "juice bar benefits", "juice bar benefit included", "juice bar benefit package", "includes juice bar benefit", "free juice bar benefit", "juice bar benefit-program", "juice-bar benefit-program", "juice bar benefit plan", "juice bar benefit offered", "juice bar benefits program", "juice bar-benefit", "juice-bar benefit", "juice-bar-benefit", "juice bar-benefit program", "juice bar benefits package", "employee juice bar benefits", "juice bar benefits included"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["juice-bar benefits", "juice bar benefits plan", "juice bar benefits offered", "includes juice bar benefits", "free juice bar benefits", "a juice bar benefit", "the juice bar benefit", "(juice bar benefit)", "juice bar benefit?", "juice bar benefit:", "juice bar benefits program provided", "juice\u2013bar benefit", "a juice bar benefits", "the juice bar benefits", "free juice bar benefits program", "includes juice bar benefit program", "free juice bar benefit program", "juice bar benefit available", "juice bar benefits available", "employee juice bar benefits program", "our juice bar benefit", "with juice bar benefit", "juice bar\u2013benefit", "juice bar benefit for employees", "juice bar benefits for employees", "juice bar benefit for all employees", "juice bar benefits for all employees"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("juice bar benefit.").must).toEqual(onlySql);
  expect(post("juice  bar benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("catering operations").must).toEqual([...onlySql, { skill: "catering_operations", level: 2 }]);
  expect(post("food service").must).toEqual([...onlySql, { skill: "food_service", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

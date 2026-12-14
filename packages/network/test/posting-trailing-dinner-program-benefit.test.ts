import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["dinner program benefit", "dinner program benefit program", "dinner program provided benefit", "dinner program allowance benefit", "dinner program stipend benefit", "dinner program coverage benefit", "dinner program perk benefit program", "dinner program access benefit program", "dinner program benefit provided", "employee dinner program benefit", "dinner program benefit program provided", "dinner program benefits", "dinner program benefit included", "dinner program benefit package", "includes dinner program benefit", "free dinner program benefit", "dinner program benefit-program", "dinner-program benefit-program", "dinner program benefit plan", "dinner program benefit offered", "dinner program benefits program", "dinner program-benefit", "dinner-program benefit", "dinner-program-benefit", "dinner program-benefit program", "dinner program benefits package", "employee dinner program benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["dinner program benefits included", "dinner-program benefits", "dinner program benefits plan", "dinner program benefits offered", "includes dinner program benefits", "free dinner program benefits", "a dinner program benefit", "the dinner program benefit", "(dinner program benefit)", "dinner program benefit?", "dinner program benefit:", "dinner program benefits program provided", "dinner\u2013program benefit", "a dinner program benefits", "the dinner program benefits", "free dinner program benefits program", "includes dinner program benefit program", "free dinner program benefit program", "dinner program benefit available", "dinner program benefits available", "employee dinner program benefits program", "our dinner program benefit", "with dinner program benefit", "dinner program\u2013benefit", "dinner program benefit for employees", "dinner program benefits for employees", "dinner program benefit for all employees"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("dinner program benefit.").must).toEqual(onlySql);
  expect(post("dinner  program benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("catering operations").must).toEqual([...onlySql, { skill: "catering_operations", level: 2 }]);
  expect(post("food service").must).toEqual([...onlySql, { skill: "food_service", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

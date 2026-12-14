import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["training budget benefit", "training budget benefit program", "training budget provided benefit", "training budget allowance benefit", "training budget stipend benefit", "training budget coverage benefit", "training budget perk benefit program", "training budget access benefit program", "training budget benefit provided", "employee training budget benefit", "training budget benefit program provided", "training budget benefits", "training budget benefit included", "training budget benefit package", "includes training budget benefit", "free training budget benefit", "training budget benefit-program", "training-budget benefit-program", "training budget benefit plan", "training budget benefit offered", "training budget benefits program", "training budget-benefit", "training-budget benefit", "training-budget-benefit", "training budget-benefit program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["training budget benefits package", "employee training budget benefits", "training budget benefits included", "training-budget benefits", "training budget benefits plan", "training budget benefits offered", "includes training budget benefits", "free training budget benefits", "a training budget benefit", "the training budget benefit", "(training budget benefit)", "training budget benefit?", "training budget benefit:", "training\u2013budget benefit", "a training budget benefits", "the training budget benefits", "free training budget benefits program", "includes training budget benefit program", "free training budget benefit program", "training budget benefit available", "training budget benefits available", "our training budget benefit", "with training budget benefit", "training budget\u2013benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("training budget benefit.").must).toEqual(onlySql);
  expect(post("training  budget benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("course design").must).toEqual([...onlySql, { skill: "course_design", level: 2 }]);
  expect(post("training delivery").must).toEqual([...onlySql, { skill: "training_delivery", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

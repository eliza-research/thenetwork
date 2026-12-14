import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["training course benefit", "training course benefit program", "training course provided benefit", "training course allowance benefit", "training course stipend benefit", "training course coverage benefit", "training course perk benefit program", "training course access benefit program", "training course benefit provided", "employee training course benefit", "training course benefit program provided", "training course benefits", "training course benefit included", "training-course benefit", "training-course benefit program", "training course benefit package", "includes training course benefit", "free training course benefit", "training course benefit-program", "training-course benefit-program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["training course-benefit", "training-course-benefit", "training course-benefit program", "training course benefit plan", "training course benefit offered", "training course benefits program", "training course benefits package", "employee training course benefits", "training course benefits included", "training-course benefits", "training course benefits plan", "training course benefits offered", "includes training course benefits", "free training course benefits", "a training course benefit", "the training course benefit", "(training course benefit)", "training course benefit?", "training course benefit:", "training\u2013course benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("training course benefit.").must).toEqual(onlySql);
  expect(post("training  course benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("course design").must).toEqual([...onlySql, { skill: "course_design", level: 2 }]);
  expect(post("training delivery").must).toEqual([...onlySql, { skill: "training_delivery", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

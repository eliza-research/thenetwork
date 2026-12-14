import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["language course benefit", "language course benefit program", "language course provided benefit", "language course allowance benefit", "language course stipend benefit", "language course coverage benefit", "language course perk benefit program", "language course access benefit program", "language course benefit provided", "employee language course benefit", "language course benefit program provided", "language course benefits", "language course benefit included", "language course benefit package", "includes language course benefit", "free language course benefit", "language course benefit-program", "language-course benefit-program", "language course benefit plan", "language course benefit offered", "language course benefits program", "language course-benefit", "language-course benefit", "language-course-benefit", "language course-benefit program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["language course benefits package", "employee language course benefits", "language course benefits included", "language-course benefits", "language course benefits plan", "language course benefits offered", "includes language course benefits", "free language course benefits", "a language course benefit", "the language course benefit", "(language course benefit)", "language course benefit?", "language course benefit:", "language\u2013course benefit", "a language course benefits", "the language course benefits", "free language course benefits program", "includes language course benefit program", "free language course benefit program", "language course benefit available", "language course benefits available", "our language course benefit", "with language course benefit", "language course\u2013benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("language course benefit.").must).toEqual(onlySql);
  expect(post("language  course benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("course design").must).toEqual([...onlySql, { skill: "course_design", level: 2 }]);
  expect(post("training delivery").must).toEqual([...onlySql, { skill: "training_delivery", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["coding course benefit", "coding course benefit program", "coding course provided benefit", "coding course allowance benefit", "coding course stipend benefit", "coding course coverage benefit", "coding course perk benefit program", "coding course access benefit program", "coding course benefit provided", "employee coding course benefit", "coding course benefit program provided", "coding course benefits", "coding course benefit included", "coding course benefit package", "includes coding course benefit", "free coding course benefit", "coding course benefit-program", "coding-course benefit-program", "coding course benefit plan", "coding course benefit offered", "coding course benefits program", "coding course-benefit", "coding-course benefit", "coding-course-benefit", "coding course-benefit program", "coding course benefits package"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["employee coding course benefits", "coding course benefits included", "coding-course benefits", "coding course benefits plan", "coding course benefits offered", "includes coding course benefits", "free coding course benefits", "a coding course benefit", "the coding course benefit", "(coding course benefit)", "coding course benefit?", "coding course benefit:", "coding course benefits program provided", "coding\u2013course benefit", "a coding course benefits", "the coding course benefits", "free coding course benefits program", "includes coding course benefit program", "free coding course benefit program", "coding course benefit available", "coding course benefits available", "employee coding course benefits program", "our coding course benefit", "with coding course benefit", "coding course\u2013benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("coding course benefit.").must).toEqual(onlySql);
  expect(post("coding  course benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("course design").must).toEqual([...onlySql, { skill: "course_design", level: 2 }]);
  expect(post("training delivery").must).toEqual([...onlySql, { skill: "training_delivery", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

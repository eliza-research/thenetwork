import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["writing course benefit", "writing course benefit program", "writing course provided benefit", "writing course allowance benefit", "writing course stipend benefit", "writing course coverage benefit", "writing course perk benefit program", "writing course access benefit program", "writing course benefit provided", "employee writing course benefit", "writing course benefit program provided", "writing course benefits", "writing course benefit included", "writing course benefit package", "includes writing course benefit", "free writing course benefit", "writing course benefit-program", "writing-course benefit-program", "writing course benefit plan", "writing course benefit offered", "writing course benefits program", "writing course-benefit", "writing-course benefit", "writing-course-benefit", "writing course-benefit program", "writing course benefits package"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["employee writing course benefits", "writing course benefits included", "writing-course benefits", "writing course benefits plan", "writing course benefits offered", "includes writing course benefits", "free writing course benefits", "a writing course benefit", "the writing course benefit", "(writing course benefit)", "writing course benefit?", "writing course benefit:", "writing course benefits program provided", "writing\u2013course benefit", "a writing course benefits", "the writing course benefits", "free writing course benefits program", "includes writing course benefit program", "free writing course benefit program", "writing course benefit available", "writing course benefits available", "employee writing course benefits program", "our writing course benefit", "with writing course benefit", "writing course\u2013benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("writing course benefit.").must).toEqual(onlySql);
  expect(post("writing  course benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("course design").must).toEqual([...onlySql, { skill: "course_design", level: 2 }]);
  expect(post("training delivery").must).toEqual([...onlySql, { skill: "training_delivery", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

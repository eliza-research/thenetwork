import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["course budget benefit", "course budget benefit program", "course budget provided benefit", "course budget allowance benefit", "course budget stipend benefit", "course budget coverage benefit", "course budget perk benefit program", "course budget access benefit program", "course budget benefit provided", "employee course budget benefit", "course budget benefit program provided", "course budget benefits", "course budget benefit included", "course budget benefit package", "includes course budget benefit", "free course budget benefit", "course budget benefit-program", "course-budget benefit-program", "course budget benefit plan", "course budget benefit offered", "course budget benefits program", "course budget-benefit", "course-budget benefit", "course-budget-benefit", "course budget-benefit program", "course budget benefits package", "employee course budget benefits", "course budget benefits included", "course-budget benefits", "course budget benefits plan", "course budget benefits offered"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["includes course budget benefits", "free course budget benefits", "a course budget benefit", "the course budget benefit", "(course budget benefit)", "course budget benefit?", "course budget benefit:", "course budget benefits program provided", "course\u2013budget benefit", "a course budget benefits", "the course budget benefits", "free course budget benefits program", "includes course budget benefit program", "free course budget benefit program", "course budget benefit available", "course budget benefits available", "employee course budget benefits program", "our course budget benefit", "with course budget benefit", "course budget\u2013benefit", "course budget benefit for employees", "course budget benefits for employees", "course budget benefit for all employees", "course budget benefits for all employees", "course budget benefit for staff", "course budget benefits for staff", "course budget benefit for all staff", "course budget benefits for all staff", "course\u2014budget benefit", "course budget\u2014benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("course budget benefit.").must).toEqual(onlySql);
  expect(post("course  budget benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("course design").must).toEqual([...onlySql, { skill: "course_design", level: 2 }]);
  expect(post("training delivery").must).toEqual([...onlySql, { skill: "training_delivery", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

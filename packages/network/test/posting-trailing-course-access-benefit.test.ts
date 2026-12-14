import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["course access benefit", "course access benefit program", "course access provided benefit", "course access allowance benefit", "course access stipend benefit", "course access coverage benefit", "course access perk benefit program", "course access access benefit program", "course access benefit provided", "employee course access benefit", "course access benefit program provided", "course access benefits", "course access benefit included", "course access benefit package", "includes course access benefit", "free course access benefit", "course access benefit-program", "course-access benefit-program", "course access benefit plan", "course access benefit offered", "course access benefits program", "course access-benefit", "course-access benefit", "course-access-benefit", "course access-benefit program", "course access benefits package", "employee course access benefits", "course access benefits included", "course-access benefits", "course access benefits plan", "course access benefits offered", "includes course access benefits", "free course access benefits", "a course access benefit", "the course access benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["(course access benefit)", "course access benefit?", "course access benefit:", "course access benefits program provided", "course\u2013access benefit", "a course access benefits", "the course access benefits", "free course access benefits program", "includes course access benefit program", "free course access benefit program", "course access benefit available", "course access benefits available", "employee course access benefits program", "our course access benefit", "with course access benefit", "course access\u2013benefit", "course access benefit for employees", "course access benefits for employees", "course access benefit for all employees", "course access benefits for all employees", "course access benefit for staff", "course access benefits for staff", "course access benefit for all staff", "course access benefits for all staff", "course\u2014access benefit", "course access\u2014benefit", "course\u2014access benefits", "course access\u2014benefits", "course\u2013access benefits", "course access\u2013benefits", "course access-benefits", "course-access-benefits", "course access-benefits program", "course-access benefits program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("course access benefit.").must).toEqual(onlySql);
  expect(post("course  access benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("course design").must).toEqual([...onlySql, { skill: "course_design", level: 2 }]);
  expect(post("training delivery").must).toEqual([...onlySql, { skill: "training_delivery", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

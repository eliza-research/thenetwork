import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["course discount benefit", "course discount benefit program", "course discount provided benefit", "course discount allowance benefit", "course discount stipend benefit", "course discount coverage benefit", "course discount perk benefit program", "course discount access benefit program", "course discount benefit provided", "employee course discount benefit", "course discount benefit program provided", "course discount benefits", "course discount benefit included", "course discount benefit package", "includes course discount benefit", "free course discount benefit", "course discount benefit-program", "course-discount benefit-program", "course discount benefit plan", "course discount benefit offered", "course discount benefits program", "course discount-benefit", "course-discount benefit", "course-discount-benefit", "course discount-benefit program", "course discount benefits package", "employee course discount benefits", "course discount benefits included", "course-discount benefits", "course discount benefits plan", "course discount benefits offered", "includes course discount benefits", "free course discount benefits", "a course discount benefit", "the course discount benefit", "(course discount benefit)", "course discount benefit?", "course discount benefit:", "course\u2013discount benefit", "a course discount benefits", "the course discount benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["free course discount benefits program", "includes course discount benefit program", "free course discount benefit program", "course discount benefit available", "course discount benefits available", "our course discount benefit", "with course discount benefit", "course discount\u2013benefit", "course discount benefit for employees", "course discount benefits for employees", "course discount benefit for staff", "course discount benefits for staff", "course discount benefit for all staff", "course discount benefits for all staff", "course\u2014discount benefit", "course discount\u2014benefit", "course\u2014discount benefits", "course discount\u2014benefits", "course\u2013discount benefits", "course discount\u2013benefits", "course discount-benefits", "course-discount-benefits", "course discount-benefits program", "course-discount benefits program", "course discount benefit for all employees", "course discount benefits for all employees", "course-discount benefit program", "course-discount benefit plan", "course-discount benefits plan", "course discount benefit programs", "course discount benefits programs", "course discount benefits-program", "course\u2013discount benefit program", "course\u2014discount benefit program", "a course discount benefit program", "the course discount benefit program", "a course discount benefits program", "course\u2013discount\u2013benefit", "course\u2013discount\u2013benefits", "course\u2014discount\u2014benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("course discount benefit.").must).toEqual(onlySql);
  expect(post("course  discount benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("course design").must).toEqual([...onlySql, { skill: "course_design", level: 2 }]);
  expect(post("training delivery").must).toEqual([...onlySql, { skill: "training_delivery", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

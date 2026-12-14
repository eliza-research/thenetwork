import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["education budget benefit", "education budget benefit program", "education budget provided benefit", "education budget allowance benefit", "education budget stipend benefit", "education budget coverage benefit", "education budget perk benefit program", "education budget access benefit program", "education budget benefit provided", "employee education budget benefit", "education budget benefits", "education budget benefit included", "education budget benefit package", "includes education budget benefit", "free education budget benefit", "education budget benefit-program", "education-budget benefit-program", "education budget benefit plan", "education budget benefit offered", "education budget benefits program", "education budget-benefit", "education-budget benefit", "education-budget-benefit", "education budget-benefit program", "education budget benefits package", "employee education budget benefits", "education budget benefits included", "education-budget benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["education budget benefits plan", "education budget benefits offered", "includes education budget benefits", "free education budget benefits", "a education budget benefit", "the education budget benefit", "(education budget benefit)", "education budget benefit?", "education budget benefit:", "education\u2013budget benefit", "a education budget benefits", "the education budget benefits", "free education budget benefits program", "free education budget benefit program", "education budget benefit available", "education budget benefits available", "our education budget benefit", "with education budget benefit", "education budget\u2013benefit", "education budget benefit for employees", "education budget benefits for employees", "education budget benefit for staff", "education budget benefits for staff", "education budget benefit for all staff", "education budget benefits for all staff", "education\u2014budget benefit", "education budget\u2014benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("education budget benefit.").must).toEqual(onlySql);
  expect(post("education  budget benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("course design").must).toEqual([...onlySql, { skill: "course_design", level: 2 }]);
  expect(post("training delivery").must).toEqual([...onlySql, { skill: "training_delivery", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

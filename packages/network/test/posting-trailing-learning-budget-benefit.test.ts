import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["learning budget benefit", "learning budget benefit program", "learning budget provided benefit", "learning budget allowance benefit", "learning budget stipend benefit", "learning budget coverage benefit", "learning budget perk benefit program", "learning budget access benefit program", "learning budget benefit provided", "employee learning budget benefit", "learning budget benefit program provided", "learning budget benefits", "learning budget benefit included", "learning budget benefit package", "includes learning budget benefit", "free learning budget benefit", "learning budget benefit-program", "learning-budget benefit-program", "learning budget benefit plan", "learning budget benefit offered", "learning budget benefits program", "learning budget-benefit", "learning-budget benefit", "learning-budget-benefit", "learning budget-benefit program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["learning budget benefits package", "employee learning budget benefits", "learning budget benefits included", "learning-budget benefits", "learning budget benefits plan", "learning budget benefits offered", "includes learning budget benefits", "free learning budget benefits", "a learning budget benefit", "the learning budget benefit", "(learning budget benefit)", "learning budget benefit?", "learning budget benefit:", "learning\u2013budget benefit", "a learning budget benefits", "the learning budget benefits", "free learning budget benefits program", "includes learning budget benefit program", "free learning budget benefit program", "learning budget benefit available", "learning budget benefits available", "our learning budget benefit", "with learning budget benefit", "learning budget\u2013benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("learning budget benefit.").must).toEqual(onlySql);
  expect(post("learning  budget benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("course design").must).toEqual([...onlySql, { skill: "course_design", level: 2 }]);
  expect(post("training delivery").must).toEqual([...onlySql, { skill: "training_delivery", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

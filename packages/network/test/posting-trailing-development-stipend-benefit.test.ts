import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["development stipend benefit", "development stipend benefit program", "development stipend provided benefit", "development stipend allowance benefit", "development stipend stipend benefit", "development stipend coverage benefit", "development stipend perk benefit program", "development stipend benefit provided", "employee development stipend benefit", "development stipend benefits", "development stipend benefit included", "development stipend benefit package", "includes development stipend benefit", "free development stipend benefit", "development stipend benefit-program", "development-stipend benefit-program", "development stipend benefit plan", "development stipend benefit offered", "development stipend benefits program", "development stipend-benefit", "development-stipend benefit", "development-stipend-benefit", "development stipend-benefit program", "development stipend benefits package", "employee development stipend benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["development stipend benefits included", "development-stipend benefits", "development stipend benefits plan", "development stipend benefits offered", "includes development stipend benefits", "free development stipend benefits", "a development stipend benefit", "the development stipend benefit", "(development stipend benefit)", "development stipend benefit?", "development stipend benefit:", "development\u2013stipend benefit", "a development stipend benefits", "the development stipend benefits", "free development stipend benefit program", "development stipend benefit available", "development stipend benefits available", "our development stipend benefit", "with development stipend benefit", "development stipend\u2013benefit", "development stipend benefit for staff", "development stipend benefits for staff", "development\u2014stipend benefit", "development stipend\u2014benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("development stipend benefit.").must).toEqual(onlySql);
  expect(post("development  stipend benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("course design").must).toEqual([...onlySql, { skill: "course_design", level: 2 }]);
  expect(post("training delivery").must).toEqual([...onlySql, { skill: "training_delivery", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

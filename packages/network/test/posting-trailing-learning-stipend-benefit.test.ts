import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["learning stipend benefit", "learning stipend benefit program", "learning stipend provided benefit", "learning stipend allowance benefit", "learning stipend stipend benefit", "learning stipend coverage benefit", "learning stipend perk benefit program", "learning stipend access benefit program", "learning stipend benefit provided", "employee learning stipend benefit", "learning stipend benefits", "learning stipend benefit included", "learning stipend benefit package", "includes learning stipend benefit", "free learning stipend benefit", "learning stipend benefit-program", "learning-stipend benefit-program", "learning stipend benefit plan", "learning stipend benefit offered", "learning stipend benefits program", "learning stipend-benefit", "learning-stipend benefit", "learning-stipend-benefit", "learning stipend-benefit program", "learning stipend benefits package", "employee learning stipend benefits", "learning stipend benefits included", "learning-stipend benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["learning stipend benefits plan", "learning stipend benefits offered", "includes learning stipend benefits", "free learning stipend benefits", "a learning stipend benefit", "the learning stipend benefit", "(learning stipend benefit)", "learning stipend benefit?", "learning stipend benefit:", "learning\u2013stipend benefit", "a learning stipend benefits", "the learning stipend benefits", "free learning stipend benefits program", "free learning stipend benefit program", "learning stipend benefit available", "learning stipend benefits available", "our learning stipend benefit", "with learning stipend benefit", "learning stipend\u2013benefit", "learning stipend benefit for employees", "learning stipend benefits for employees", "learning stipend benefit for staff", "learning stipend benefits for staff", "learning stipend benefit for all staff", "learning stipend benefits for all staff", "learning\u2014stipend benefit", "learning stipend\u2014benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("learning stipend benefit.").must).toEqual(onlySql);
  expect(post("learning  stipend benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("course design").must).toEqual([...onlySql, { skill: "course_design", level: 2 }]);
  expect(post("training delivery").must).toEqual([...onlySql, { skill: "training_delivery", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

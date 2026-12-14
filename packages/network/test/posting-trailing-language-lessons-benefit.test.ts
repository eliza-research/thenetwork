import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["language lessons benefit", "language lessons benefit program", "language lessons provided benefit", "language lessons allowance benefit", "language lessons stipend benefit", "language lessons coverage benefit", "language lessons perk benefit program", "language lessons access benefit program", "language lessons benefit provided", "employee language lessons benefit", "language lessons benefits", "language lessons benefit included", "language-lessons benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["language-lessons benefit program", "language lessons benefit package", "includes language lessons benefit", "free language lessons benefit", "language lessons benefit-program", "language-lessons benefit-program", "language lessons-benefit", "language-lessons-benefit", "language lessons-benefit program", "language lessons benefit plan", "language lessons benefit offered", "language lessons benefits program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("language lessons benefit.").must).toEqual(onlySql);
  expect(post("language  lessons benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("course design").must).toEqual([...onlySql, { skill: "course_design", level: 2 }]);
  expect(post("training delivery").must).toEqual([...onlySql, { skill: "training_delivery", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

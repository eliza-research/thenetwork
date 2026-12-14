import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["library card benefit", "library card benefit program", "library card provided benefit", "library card allowance benefit", "library card stipend benefit", "library card coverage benefit", "library card perk benefit program", "library card access benefit program", "library card benefit provided", "employee library card benefit", "library card benefit program provided", "library card benefits", "library card benefit included"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["library-card benefit", "library-card benefit program", "library card benefit package", "includes library card benefit", "free library card benefit", "library card benefit-program", "library-card benefit-program", "library card-benefit", "library-card-benefit", "library card-benefit program", "library card benefit plan", "library card benefit offered", "library card benefits program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("library card benefit.").must).toEqual(onlySql);
  expect(post("library  card benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("course design").must).toEqual([...onlySql, { skill: "course_design", level: 2 }]);
  expect(post("training delivery").must).toEqual([...onlySql, { skill: "training_delivery", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

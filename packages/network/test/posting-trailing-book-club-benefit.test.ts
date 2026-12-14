import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["book club benefit", "book club benefit program", "book club provided benefit", "book club allowance benefit", "book club stipend benefit", "book club coverage benefit", "book club perk benefit program", "book club access benefit program", "book club benefit provided", "employee book club benefit", "book club benefit program provided", "book club benefits", "book club benefit included"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["book-club benefit", "book-club benefit program", "book club benefit package", "includes book club benefit", "free book club benefit", "book club benefit-program", "book-club benefit-program", "book club-benefit", "book-club-benefit", "book club-benefit program", "book club benefit plan", "book club benefit offered", "book club benefits program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("book club benefit.").must).toEqual(onlySql);
  expect(post("book  club benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("course design").must).toEqual([...onlySql, { skill: "course_design", level: 2 }]);
  expect(post("training delivery").must).toEqual([...onlySql, { skill: "training_delivery", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

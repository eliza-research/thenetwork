import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["book allowance benefit", "book allowance benefit program", "book allowance provided benefit", "book allowance allowance benefit", "book allowance stipend benefit", "book allowance coverage benefit", "book allowance perk benefit program", "book allowance access benefit program", "book allowance benefit provided", "employee book allowance benefit", "book allowance benefit program provided", "book allowance benefits", "book allowance benefit included", "book-allowance benefit", "book-allowance benefit program", "book allowance benefit package", "includes book allowance benefit", "free book allowance benefit", "book allowance benefit-program", "book-allowance benefit-program", "book allowance-benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["book-allowance-benefit", "book allowance-benefit program", "book allowance benefit plan", "book allowance benefit offered", "book allowance benefits program", "book allowance benefits package", "employee book allowance benefits", "book allowance benefits included", "book-allowance benefits", "book allowance benefits plan", "book allowance benefits offered", "includes book allowance benefits", "free book allowance benefits", "a book allowance benefit", "the book allowance benefit", "(book allowance benefit)", "book allowance benefit?", "book allowance benefit:", "book allowance benefits program provided", "book\u2013allowance benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("book allowance benefit.").must).toEqual(onlySql);
  expect(post("book  allowance benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("course design").must).toEqual([...onlySql, { skill: "course_design", level: 2 }]);
  expect(post("training delivery").must).toEqual([...onlySql, { skill: "training_delivery", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["book budget benefit", "book budget benefit program", "book budget provided benefit", "book budget allowance benefit", "book budget stipend benefit", "book budget coverage benefit", "book budget perk benefit program", "book budget access benefit program", "book budget benefit provided", "employee book budget benefit", "book budget benefit program provided", "book budget benefits", "book budget benefit included", "book budget benefit package", "includes book budget benefit", "free book budget benefit", "book budget benefit-program", "book-budget benefit-program", "book budget benefit plan", "book budget benefit offered", "book budget benefits program", "book budget-benefit", "book-budget benefit", "book-budget-benefit", "book budget-benefit program", "book budget benefits package"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["employee book budget benefits", "book budget benefits included", "book-budget benefits", "book budget benefits plan", "book budget benefits offered", "includes book budget benefits", "free book budget benefits", "a book budget benefit", "the book budget benefit", "(book budget benefit)", "book budget benefit?", "book budget benefit:", "book budget benefits program provided", "book\u2013budget benefit", "a book budget benefits", "the book budget benefits", "free book budget benefits program", "includes book budget benefit program", "free book budget benefit program", "book budget benefit available", "book budget benefits available", "employee book budget benefits program", "our book budget benefit", "with book budget benefit", "book budget\u2013benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("book budget benefit.").must).toEqual(onlySql);
  expect(post("book  budget benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("course design").must).toEqual([...onlySql, { skill: "course_design", level: 2 }]);
  expect(post("training delivery").must).toEqual([...onlySql, { skill: "training_delivery", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

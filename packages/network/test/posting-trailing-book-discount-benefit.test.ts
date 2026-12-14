import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["book discount benefit", "book discount benefit program", "book discount provided benefit", "book discount allowance benefit", "book discount stipend benefit", "book discount coverage benefit", "book discount perk benefit program", "book discount access benefit program", "book discount benefit provided", "employee book discount benefit", "book discount benefit program provided", "book discount benefits", "book discount benefit included", "book discount benefit package", "includes book discount benefit", "free book discount benefit", "book discount benefit-program", "book-discount benefit-program", "book discount benefit plan", "book discount benefit offered", "book discount benefits program", "book discount-benefit", "book-discount benefit", "book-discount-benefit", "book discount-benefit program", "book discount benefits package", "employee book discount benefits", "book discount benefits included", "book-discount benefits", "book discount benefits plan", "book discount benefits offered", "includes book discount benefits", "free book discount benefits", "a book discount benefit", "the book discount benefit", "(book discount benefit)", "book discount benefit?", "book discount benefit:", "book discount benefits program provided", "book\u2013discount benefit", "a book discount benefits", "the book discount benefits", "book discount benefit for team", "book discount benefits for team", "book discount benefit for the team", "book discount benefits for the team"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["free book discount benefits program", "includes book discount benefit program", "free book discount benefit program", "book discount benefit available", "book discount benefits available", "employee book discount benefits program", "our book discount benefit", "with book discount benefit", "book discount\u2013benefit", "book discount benefit for employees", "book discount benefits for employees", "book discount benefit for all employees", "book discount benefits for all employees", "book discount benefit for staff", "book discount benefits for staff", "book discount benefit for all staff", "book discount benefits for all staff", "book\u2014discount benefit", "book discount\u2014benefit", "book\u2014discount benefits", "book discount\u2014benefits", "book\u2013discount benefits", "book discount\u2013benefits", "book discount-benefits", "book-discount-benefits", "book discount-benefits program", "book-discount benefits program", "book-discount benefit program", "book-discount benefit plan", "book-discount benefits plan", "book discount benefit programs", "book discount benefits programs", "book discount benefits-program", "book\u2013discount benefit program", "book\u2014discount benefit program", "a book discount benefit program", "the book discount benefit program", "a book discount benefits program", "book\u2013discount\u2013benefit", "book\u2013discount\u2013benefits", "book\u2014discount\u2014benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("book discount benefit.").must).toEqual(onlySql);
  expect(post("book  discount benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("course design").must).toEqual([...onlySql, { skill: "course_design", level: 2 }]);
  expect(post("training delivery").must).toEqual([...onlySql, { skill: "training_delivery", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

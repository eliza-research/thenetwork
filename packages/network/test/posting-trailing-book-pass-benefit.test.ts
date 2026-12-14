import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["book pass benefit", "book pass benefit program", "book pass provided benefit", "book pass allowance benefit", "book pass stipend benefit", "book pass coverage benefit", "book pass perk benefit program", "book pass access benefit program", "book pass benefit provided", "employee book pass benefit", "book pass benefit program provided", "book pass benefits", "book pass benefit included", "book pass benefit package", "includes book pass benefit", "free book pass benefit", "book pass benefit-program", "book-pass benefit-program", "book pass benefit plan", "book pass benefit offered", "book pass benefits program", "book pass-benefit", "book-pass benefit", "book-pass-benefit", "book pass-benefit program", "book pass benefits package", "employee book pass benefits", "book pass benefits included", "book-pass benefits", "book pass benefits plan", "book pass benefits offered", "includes book pass benefits", "free book pass benefits", "a book pass benefit", "the book pass benefit", "(book pass benefit)", "book pass benefit?", "book pass benefit:", "book pass benefits program provided", "book\u2013pass benefit", "a book pass benefits", "the book pass benefits", "free book pass benefits program", "includes book pass benefit program", "free book pass benefit program", "book pass benefit available", "book pass benefits available", "employee book pass benefits program", "our book pass benefit", "with book pass benefit", "book pass\u2013benefit", "book pass benefit for employees", "book pass benefits for employees", "book pass benefit for all employees", "book pass benefits for all employees", "book pass benefit for staff", "book pass benefits for staff", "book pass benefit for all staff", "book pass benefits for all staff", "book\u2014pass benefit", "book pass\u2014benefit", "book\u2014pass benefits", "book pass\u2014benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["book\u2013pass benefits", "book pass\u2013benefits", "book pass-benefits", "book-pass-benefits", "book pass-benefits program", "book-pass benefits program", "book-pass benefit program", "book-pass benefit plan", "book-pass benefits plan", "book pass benefit programs", "book pass benefits programs", "book pass benefits-program", "book\u2013pass benefit program", "book\u2014pass benefit program", "a book pass benefit program", "the book pass benefit program", "a book pass benefits program", "book\u2013pass\u2013benefit", "book\u2013pass\u2013benefits", "book\u2014pass\u2014benefit", "book pass benefit for team", "book pass benefits for team", "book pass benefit for the team", "book pass benefits for the team", "including book pass benefit", "including book pass benefits", "includes a book pass benefit", "includes the book pass benefit", "including a book pass benefit", "including the book pass benefit", "your book pass benefit", "book pass benefit packages", "book pass benefit plans", "book pass benefits packages", "book pass benefits plans", "book pass benefit for everyone", "book pass benefits for everyone", "book pass benefit for members", "book pass benefit for workers", "book\u2014pass\u2014benefits", "book pass benefit for team members", "book pass benefits for team members", "book pass benefit for the team members", "book pass benefits for the team members", "book pass benefit for all team members", "book pass benefit for colleagues", "book pass benefits for colleagues", "book pass benefit for teammates", "book pass benefits for teammates", "book pass benefits for workers", "book pass benefit for all workers", "book pass benefit for personnel", "book pass benefits for personnel", "book pass benefits for all workers", "book pass benefits for all team members", "book pass benefit for all colleagues", "book pass benefits for all colleagues", "book pass benefit for all teammates", "book pass benefits for all teammates", "book pass benefit for all personnel", "book pass benefits for all personnel", "book pass benefits for all members", "book pass benefit for all members"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("book pass benefit.").must).toEqual(onlySql);
  expect(post("book  pass benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("course design").must).toEqual([...onlySql, { skill: "course_design", level: 2 }]);
  expect(post("training delivery").must).toEqual([...onlySql, { skill: "training_delivery", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

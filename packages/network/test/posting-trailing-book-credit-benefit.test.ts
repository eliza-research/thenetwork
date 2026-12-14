import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["book credit benefit", "book credit benefit program", "book credit provided benefit", "book credit allowance benefit", "book credit stipend benefit", "book credit coverage benefit", "book credit perk benefit program", "book credit access benefit program", "book credit benefit provided", "employee book credit benefit", "book credit benefit program provided", "book credit benefits", "book credit benefit included", "book credit benefit package", "includes book credit benefit", "free book credit benefit", "book credit benefit-program", "book-credit benefit-program", "book credit benefit plan", "book credit benefit offered", "book credit benefits program", "book credit-benefit", "book-credit benefit", "book-credit-benefit", "book credit-benefit program", "book credit benefits package", "employee book credit benefits", "book credit benefits included", "book-credit benefits", "book credit benefits plan", "book credit benefits offered", "includes book credit benefits", "free book credit benefits", "a book credit benefit", "the book credit benefit", "(book credit benefit)", "book credit benefit?", "book credit benefit:", "book credit benefits program provided", "book\u2013credit benefit", "a book credit benefits", "the book credit benefits", "free book credit benefits program", "includes book credit benefit program", "free book credit benefit program", "book credit benefit available", "book credit benefits available", "employee book credit benefits program", "our book credit benefit", "with book credit benefit", "book credit\u2013benefit", "book credit benefit for employees", "book credit benefit for team members", "book credit benefits for team members", "book credit benefit for the team members", "book credit benefit for all team members", "book credit benefit for colleagues", "book credit benefits for colleagues", "book credit benefit for teammates", "book credit benefits for teammates", "book credit benefits for workers", "book credit benefit for all workers", "book credit benefit for personnel", "book credit benefits for personnel"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["book credit benefits for employees", "book credit benefit for all employees", "book credit benefits for all employees", "book credit benefit for staff", "book credit benefits for staff", "book credit benefit for all staff", "book credit benefits for all staff", "book\u2014credit benefit", "book credit\u2014benefit", "book\u2014credit benefits", "book credit\u2014benefits", "book\u2013credit benefits", "book credit\u2013benefits", "book credit-benefits", "book-credit-benefits", "book credit-benefits program", "book-credit benefits program", "book-credit benefit program", "book-credit benefit plan", "book-credit benefits plan", "book credit benefit programs", "book credit benefits programs", "book credit benefits-program", "book\u2013credit benefit program", "book\u2014credit benefit program", "a book credit benefit program", "the book credit benefit program", "a book credit benefits program", "book\u2013credit\u2013benefit", "book\u2013credit\u2013benefits", "book\u2014credit\u2014benefit", "book credit benefit for team", "book credit benefits for team", "book credit benefit for the team", "book credit benefits for the team", "including book credit benefit", "including book credit benefits", "includes a book credit benefit", "includes the book credit benefit", "including a book credit benefit", "including the book credit benefit", "your book credit benefit", "book credit benefit packages", "book credit benefit plans", "book credit benefits packages", "book credit benefits plans", "book credit benefit for everyone", "book credit benefits for everyone", "book credit benefit for members", "book credit benefit for workers", "book\u2014credit\u2014benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("book credit benefit.").must).toEqual(onlySql);
  expect(post("book  credit benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("course design").must).toEqual([...onlySql, { skill: "course_design", level: 2 }]);
  expect(post("training delivery").must).toEqual([...onlySql, { skill: "training_delivery", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

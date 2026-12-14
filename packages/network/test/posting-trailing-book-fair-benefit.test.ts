import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["book fair benefit", "book fair benefit program", "book fair provided benefit", "book fair allowance benefit", "book fair stipend benefit", "book fair coverage benefit", "book fair perk benefit program", "book fair access benefit program", "book fair benefit provided", "employee book fair benefit", "book fair benefit program provided", "book fair benefits", "book fair benefit included", "book fair benefit package", "includes book fair benefit", "free book fair benefit", "book fair benefit-program", "book-fair benefit-program", "book fair benefit plan", "book fair benefit offered", "book fair benefits program", "book fair-benefit", "book-fair benefit", "book-fair-benefit", "book fair-benefit program", "book fair benefits package", "employee book fair benefits", "book fair benefits included", "book-fair benefits", "book fair benefits plan", "book fair benefits offered", "includes book fair benefits", "free book fair benefits", "a book fair benefit", "the book fair benefit", "(book fair benefit)", "book fair benefit?", "book fair benefit:", "book fair benefits program provided", "book\u2013fair benefit", "a book fair benefits", "the book fair benefits", "free book fair benefits program", "includes book fair benefit program", "free book fair benefit program", "book fair benefit available", "book fair benefits available", "employee book fair benefits program", "our book fair benefit", "with book fair benefit", "book fair\u2013benefit", "book fair benefit for employees", "book fair benefits for employees", "book fair benefit for all employees", "book fair benefits for all employees", "book fair benefit for staff", "book fair benefits for staff", "book fair benefit for all staff"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["book fair benefits for all staff", "book\u2014fair benefit", "book fair\u2014benefit", "book\u2014fair benefits", "book fair\u2014benefits", "book\u2013fair benefits", "book fair\u2013benefits", "book fair-benefits", "book-fair-benefits", "book fair-benefits program", "book-fair benefits program", "book-fair benefit program", "book-fair benefit plan", "book-fair benefits plan", "book fair benefit programs", "book fair benefits programs", "book fair benefits-program", "book\u2013fair benefit program", "book\u2014fair benefit program", "a book fair benefit program", "the book fair benefit program", "a book fair benefits program", "book\u2013fair\u2013benefit", "book\u2013fair\u2013benefits", "book\u2014fair\u2014benefit", "book fair benefit for team", "book fair benefits for team", "book fair benefit for the team", "book fair benefits for the team", "including book fair benefit", "including book fair benefits", "includes a book fair benefit", "includes the book fair benefit", "including a book fair benefit", "including the book fair benefit", "your book fair benefit", "book fair benefit packages", "book fair benefit plans", "book fair benefits packages", "book fair benefits plans", "book fair benefit for everyone", "book fair benefits for everyone", "book fair benefit for members", "book fair benefit for workers", "book\u2014fair\u2014benefits", "book fair benefit for team members", "book fair benefits for team members", "book fair benefit for the team members", "book fair benefits for the team members", "book fair benefit for all team members", "book fair benefit for colleagues", "book fair benefits for colleagues", "book fair benefit for teammates", "book fair benefits for teammates", "book fair benefits for workers", "book fair benefit for all workers", "book fair benefit for personnel", "book fair benefits for personnel"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("book fair benefit.").must).toEqual(onlySql);
  expect(post("book  fair benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("course design").must).toEqual([...onlySql, { skill: "course_design", level: 2 }]);
  expect(post("training delivery").must).toEqual([...onlySql, { skill: "training_delivery", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

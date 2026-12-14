import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["book exchange benefit", "book exchange benefit program", "book exchange provided benefit", "book exchange allowance benefit", "book exchange stipend benefit", "book exchange coverage benefit", "book exchange perk benefit program", "book exchange access benefit program", "book exchange benefit provided", "employee book exchange benefit", "book exchange benefit program provided", "book exchange benefits", "book exchange benefit included", "book exchange benefit package", "includes book exchange benefit", "free book exchange benefit", "book exchange benefit-program", "book-exchange benefit-program", "book exchange benefit plan", "book exchange benefit offered", "book exchange benefits program", "book exchange-benefit", "book-exchange benefit", "book-exchange-benefit", "book exchange-benefit program", "book exchange benefits package", "employee book exchange benefits", "book exchange benefits included", "book-exchange benefits", "book exchange benefits plan", "book exchange benefits offered", "includes book exchange benefits", "free book exchange benefits", "a book exchange benefit", "the book exchange benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["(book exchange benefit)", "book exchange benefit?", "book exchange benefit:", "book exchange benefits program provided", "book\u2013exchange benefit", "a book exchange benefits", "the book exchange benefits", "free book exchange benefits program", "includes book exchange benefit program", "free book exchange benefit program", "book exchange benefit available", "book exchange benefits available", "employee book exchange benefits program", "our book exchange benefit", "with book exchange benefit", "book exchange\u2013benefit", "book exchange benefit for employees", "book exchange benefits for employees", "book exchange benefit for all employees", "book exchange benefits for all employees", "book exchange benefit for staff", "book exchange benefits for staff", "book exchange benefit for all staff", "book exchange benefits for all staff", "book\u2014exchange benefit", "book exchange\u2014benefit", "book\u2014exchange benefits", "book exchange\u2014benefits", "book\u2013exchange benefits", "book exchange\u2013benefits", "book exchange-benefits", "book-exchange-benefits", "book exchange-benefits program", "book-exchange benefits program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("book exchange benefit.").must).toEqual(onlySql);
  expect(post("book  exchange benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("recruiting coordination").must).toEqual([...onlySql, { skill: "recruiting_coordination", level: 2 }]);
  expect(post("community outreach").must).toEqual([...onlySql, { skill: "community_outreach", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

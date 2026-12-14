import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["privacy booth benefit", "privacy booth benefit program", "privacy booth provided benefit", "privacy booth allowance benefit", "privacy booth stipend benefit", "privacy booth coverage benefit", "privacy booth perk benefit program", "privacy booth access benefit program", "privacy booth benefit provided", "employee privacy booth benefit", "privacy booth benefit program provided", "privacy booth benefits", "privacy booth benefit included", "privacy booth benefit package", "includes privacy booth benefit", "free privacy booth benefit", "privacy booth benefit-program", "privacy-booth benefit-program", "privacy booth benefit plan", "privacy booth benefit offered", "privacy booth benefits program", "privacy booth-benefit", "privacy-booth benefit", "privacy-booth-benefit", "privacy booth-benefit program", "privacy booth benefits package", "employee privacy booth benefits", "privacy booth benefits included", "privacy-booth benefits", "privacy booth benefits plan", "privacy booth benefits offered", "includes privacy booth benefits", "free privacy booth benefits", "a privacy booth benefit", "the privacy booth benefit", "(privacy booth benefit)", "privacy booth benefit?", "privacy booth benefit:", "privacy booth benefits program provided", "privacy\u2013booth benefit", "a privacy booth benefits", "the privacy booth benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["free privacy booth benefits program", "includes privacy booth benefit program", "free privacy booth benefit program", "privacy booth benefit available", "privacy booth benefits available", "employee privacy booth benefits program", "our privacy booth benefit", "with privacy booth benefit", "privacy booth\u2013benefit", "privacy booth benefit for employees", "privacy booth benefits for employees", "privacy booth benefit for all employees", "privacy booth benefits for all employees", "privacy booth benefit for staff", "privacy booth benefits for staff", "privacy booth benefit for all staff", "privacy booth benefits for all staff", "privacy\u2014booth benefit", "privacy booth\u2014benefit", "privacy\u2014booth benefits", "privacy booth\u2014benefits", "privacy\u2013booth benefits", "privacy booth\u2013benefits", "privacy booth-benefits", "privacy-booth-benefits", "privacy booth-benefits program", "privacy-booth benefits program", "privacy-booth benefit program", "privacy-booth benefit plan", "privacy-booth benefits plan", "privacy booth benefit programs", "privacy booth benefits programs", "privacy booth benefits-program", "privacy\u2013booth benefit program", "privacy\u2014booth benefit program", "a privacy booth benefit program", "the privacy booth benefit program", "a privacy booth benefits program", "privacy\u2013booth\u2013benefit", "privacy\u2013booth\u2013benefits", "privacy\u2014booth\u2014benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("privacy booth benefit.").must).toEqual(onlySql);
  expect(post("privacy  booth benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("event planning").must).toEqual([...onlySql, { skill: "event_planning", level: 2 }]);
  expect(post("facilities management").must).toEqual([...onlySql, { skill: "facilities_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

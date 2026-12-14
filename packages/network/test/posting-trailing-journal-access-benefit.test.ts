import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["journal access benefit", "journal access benefit program", "journal access provided benefit", "journal access allowance benefit", "journal access stipend benefit", "journal access coverage benefit", "journal access perk benefit program", "journal access access benefit program", "journal access benefit provided", "employee journal access benefit", "journal access benefit program provided", "journal access benefits", "journal access benefit included", "journal access benefit package", "includes journal access benefit", "free journal access benefit", "journal access benefit-program", "journal-access benefit-program", "journal access benefit plan", "journal access benefit offered", "journal access benefits program", "journal access-benefit", "journal-access benefit", "journal-access-benefit", "journal access-benefit program", "journal access benefits package", "employee journal access benefits", "journal access benefits included", "journal-access benefits", "journal access benefits plan", "journal access benefits offered", "includes journal access benefits", "free journal access benefits", "a journal access benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["the journal access benefit", "(journal access benefit)", "journal access benefit?", "journal access benefit:", "journal access benefits program provided", "journal\u2013access benefit", "a journal access benefits", "the journal access benefits", "free journal access benefits program", "includes journal access benefit program", "free journal access benefit program", "journal access benefit available", "journal access benefits available", "employee journal access benefits program", "our journal access benefit", "with journal access benefit", "journal access\u2013benefit", "journal access benefit for employees", "journal access benefits for employees", "journal access benefit for all employees", "journal access benefit for staff", "journal access benefits for staff", "journal access benefit for all staff", "journal access benefits for all staff", "journal\u2014access benefit", "journal access\u2014benefit", "journal\u2014access benefits", "journal access\u2014benefits", "journal\u2013access benefits", "journal access\u2013benefits", "journal access-benefits", "journal-access-benefits", "journal access-benefits program", "journal-access benefits program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("journal access benefit.").must).toEqual(onlySql);
  expect(post("journal  access benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("course design").must).toEqual([...onlySql, { skill: "course_design", level: 2 }]);
  expect(post("training delivery").must).toEqual([...onlySql, { skill: "training_delivery", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

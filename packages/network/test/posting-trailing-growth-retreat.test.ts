import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["mentorship program", "promotion from within", "internal mobility", "annual retreat", "company retreat", "summer fridays", "no-meeting fridays"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["learning opportunities", "training opportunities", "tuition assistance", "student loan repayment", "childcare assistance", "fertility benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("adjacent real skills survive", () => {
  expect(post("mentorship coaching").must).toEqual([...onlySql, { skill: "mentorship_coaching", level: 2 }]);
  expect(post("retreat planning").must).toEqual([...onlySql, { skill: "retreat_planning", level: 2 }]);
  expect(post("tuition assistance administration").must).toEqual([...onlySql, { skill: "tuition_assistance_administration", level: 2 }]);
  expect(post("student loan advising").must).toEqual([...onlySql, { skill: "student_loan_advising", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

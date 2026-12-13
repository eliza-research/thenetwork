import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["student loan assistance", "student loan repayment program", "student loan benefit", "loan repayment assistance", "student loan repayment assistance", "student loan repayment benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["education loan assistance", "student loan assistance program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("adjacent real skills survive", () => {
  expect(post("student services").must).toEqual([...onlySql, { skill: "student_services", level: 2 }]);
  expect(post("loan processing").must).toEqual([...onlySql, { skill: "loan_processing", level: 2 }]);
  expect(post("student advising").must).toEqual([...onlySql, { skill: "student_advising", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

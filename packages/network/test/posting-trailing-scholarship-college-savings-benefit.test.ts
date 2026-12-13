import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["scholarship program", "dependent scholarship", "college savings benefit", "scholarship benefit", "education savings benefit", "529 contribution"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["529 plan contribution", "dependent scholarship program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("adjacent real skills survive", () => {
  expect(post("scholarship administration").must).toEqual([...onlySql, { skill: "scholarship_administration", level: 2 }]);
  expect(post("college advising").must).toEqual([...onlySql, { skill: "college_advising", level: 2 }]);
  expect(post("financial aid advising").must).toEqual([...onlySql, { skill: "financial_aid_advising", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

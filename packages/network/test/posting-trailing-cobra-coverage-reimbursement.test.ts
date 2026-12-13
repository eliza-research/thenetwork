import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["cobra coverage", "cobra reimbursement", "cobra benefit", "cobra benefits", "cobra insurance", "monthly cobra reimbursement"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["cobra coverage program", "cobra reimbursement program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("adjacent real skills survive", () => {
  expect(post("cobra compliance").must).toEqual([...onlySql, { skill: "cobra_compliance", level: 2 }]);
  expect(post("hr compliance").must).toEqual([...onlySql, { skill: "hr_compliance", level: 2 }]);
  expect(post("benefits consulting").must).toEqual([...onlySql, { skill: "benefits_consulting", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

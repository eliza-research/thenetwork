import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["dependent care benefits", "dependent care fsa", "childcare reimbursement", "daycare reimbursement", "backup care benefit", "dependent care benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["dependent care account", "backup care benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("adjacent real skills survive", () => {
  expect(post("child development").must).toEqual([...onlySql, { skill: "child_development", level: 2 }]);
  expect(post("daycare management").must).toEqual([...onlySql, { skill: "daycare_management", level: 2 }]);
  expect(post("care coordination").must).toEqual([...onlySql, { skill: "care_coordination", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

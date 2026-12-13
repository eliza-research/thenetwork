import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["hearing aid benefit", "hearing aids coverage", "hearing aid coverage provided", "hearing device benefit program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["hearing aid allowance benefit", "hearing aids benefit program", "hearing aid reimbursement benefit", "hearing device coverage benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("adjacent real skills survive", () => {
  expect(post("workforce scheduling").must).toEqual([...onlySql, { skill: "workforce_scheduling", level: 2 }]);
  expect(post("shift planning").must).toEqual([...onlySql, { skill: "shift_planning", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

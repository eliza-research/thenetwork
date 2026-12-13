import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["tool reimbursement", "tool stipend", "tools provided", "tool purchase program", "tool purchase reimbursement", "tools allowance"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["tools reimbursement", "tools stipend"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("adjacent real skills survive", () => {
  expect(post("tool maintenance").must).toEqual([...onlySql, { skill: "tool_maintenance", level: 2 }]);
  expect(post("tool design").must).toEqual([...onlySql, { skill: "tool_design", level: 2 }]);
  expect(post("tool repair").must).toEqual([...onlySql, { skill: "tool_repair", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

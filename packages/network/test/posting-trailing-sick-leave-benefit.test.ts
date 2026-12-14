import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["sick leave benefit", "sick leave benefit program", "sick leave provided benefit", "sick leave allowance benefit", "sick leave stipend benefit", "sick leave coverage benefit", "sick leave perk benefit program", "sick leave access benefit program", "sick leave benefit provided", "employee sick leave benefit", "sick leave benefit program provided", "sick leave benefits", "sick leave benefit included"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["sick-leave benefit", "sick-leave benefit program", "sick leave benefit package", "includes sick leave benefit", "free sick leave benefit", "sick leave benefit-program", "sick-leave benefit-program", "sick leave-benefit", "sick-leave-benefit", "sick leave-benefit program", "sick leave benefit plan", "sick leave benefit offered", "sick leave benefits program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("sick leave benefit.").must).toEqual(onlySql);
  expect(post("sick  leave benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("recruiting coordination").must).toEqual([...onlySql, { skill: "recruiting_coordination", level: 2 }]);
  expect(post("community outreach").must).toEqual([...onlySql, { skill: "community_outreach", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["anniversary leave benefit", "anniversary leave benefit program", "anniversary leave provided benefit", "anniversary leave allowance benefit", "anniversary leave stipend benefit", "anniversary leave coverage benefit", "anniversary leave perk benefit program", "anniversary leave access benefit program", "anniversary leave benefit provided", "employee anniversary leave benefit", "anniversary leave benefits", "anniversary leave benefit included", "anniversary-leave benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["anniversary-leave benefit program", "anniversary leave benefit package", "includes anniversary leave benefit", "free anniversary leave benefit", "anniversary leave benefit-program", "anniversary-leave benefit-program", "anniversary leave-benefit", "anniversary-leave-benefit", "anniversary leave-benefit program", "anniversary leave benefit plan", "anniversary leave benefit offered", "anniversary leave benefits program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("anniversary leave benefit.").must).toEqual(onlySql);
  expect(post("anniversary  leave benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("recruiting coordination").must).toEqual([...onlySql, { skill: "recruiting_coordination", level: 2 }]);
  expect(post("community outreach").must).toEqual([...onlySql, { skill: "community_outreach", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

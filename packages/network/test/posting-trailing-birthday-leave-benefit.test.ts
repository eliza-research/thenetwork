import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["birthday leave benefit", "birthday leave benefit program", "birthday leave provided benefit", "birthday leave allowance benefit", "birthday leave stipend benefit", "birthday leave coverage benefit", "birthday leave perk benefit program", "birthday leave access benefit program", "birthday leave benefit provided", "employee birthday leave benefit", "birthday leave benefit program provided", "birthday leave benefits", "birthday leave benefit included"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["birthday-leave benefit", "birthday-leave benefit program", "birthday leave benefit package", "includes birthday leave benefit", "free birthday leave benefit", "birthday leave benefit-program", "birthday-leave benefit-program", "birthday leave-benefit", "birthday-leave-benefit", "birthday leave-benefit program", "birthday leave benefit plan", "birthday leave benefit offered", "birthday leave benefits program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("birthday leave benefit.").must).toEqual(onlySql);
  expect(post("birthday  leave benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("recruiting coordination").must).toEqual([...onlySql, { skill: "recruiting_coordination", level: 2 }]);
  expect(post("community outreach").must).toEqual([...onlySql, { skill: "community_outreach", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

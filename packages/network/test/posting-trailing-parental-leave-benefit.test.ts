import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["parental leave benefit", "parental leave benefit program", "parental leave provided benefit", "parental leave allowance benefit", "parental leave stipend benefit", "parental leave coverage benefit", "parental leave perk benefit program", "parental leave access benefit program", "parental leave benefit provided", "employee parental leave benefit", "parental leave benefit program provided", "parental leave benefits", "parental leave benefit included"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["parental-leave benefit", "parental-leave benefit program", "parental leave benefit package", "includes parental leave benefit", "free parental leave benefit", "parental leave benefit-program", "parental-leave benefit-program", "parental leave-benefit", "parental-leave-benefit", "parental leave-benefit program", "parental leave benefit plan", "parental leave benefit offered", "parental leave benefits program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("parental leave benefit.").must).toEqual(onlySql);
  expect(post("parental  leave benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("recruiting coordination").must).toEqual([...onlySql, { skill: "recruiting_coordination", level: 2 }]);
  expect(post("community outreach").must).toEqual([...onlySql, { skill: "community_outreach", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

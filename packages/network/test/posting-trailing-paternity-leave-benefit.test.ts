import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["paternity leave benefit", "paternity leave benefit program", "paternity leave provided benefit", "paternity leave allowance benefit", "paternity leave stipend benefit", "paternity leave coverage benefit", "paternity leave perk benefit program", "paternity leave access benefit program", "paternity leave benefit provided", "employee paternity leave benefit", "paternity leave benefit program provided", "paternity leave benefits", "paternity leave benefit included"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["paternity-leave benefit", "paternity-leave benefit program", "paternity leave benefit package", "includes paternity leave benefit", "free paternity leave benefit", "paternity leave benefit-program", "paternity-leave benefit-program", "paternity leave-benefit", "paternity-leave-benefit", "paternity leave-benefit program", "paternity leave benefit plan", "paternity leave benefit offered", "paternity leave benefits program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("paternity leave benefit.").must).toEqual(onlySql);
  expect(post("paternity  leave benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("recruiting coordination").must).toEqual([...onlySql, { skill: "recruiting_coordination", level: 2 }]);
  expect(post("community outreach").must).toEqual([...onlySql, { skill: "community_outreach", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

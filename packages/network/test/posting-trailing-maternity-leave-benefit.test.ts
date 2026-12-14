import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["maternity leave benefit", "maternity leave benefit program", "maternity leave provided benefit", "maternity leave allowance benefit", "maternity leave stipend benefit", "maternity leave coverage benefit", "maternity leave perk benefit program", "maternity leave access benefit program", "maternity leave benefit provided", "employee maternity leave benefit", "maternity leave benefit program provided", "maternity leave benefits", "maternity leave benefit included"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["maternity-leave benefit", "maternity-leave benefit program", "maternity leave benefit package", "includes maternity leave benefit", "free maternity leave benefit", "maternity leave benefit-program", "maternity-leave benefit-program", "maternity leave-benefit", "maternity-leave-benefit", "maternity leave-benefit program", "maternity leave benefit plan", "maternity leave benefit offered", "maternity leave benefits program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("maternity leave benefit.").must).toEqual(onlySql);
  expect(post("maternity  leave benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("recruiting coordination").must).toEqual([...onlySql, { skill: "recruiting_coordination", level: 2 }]);
  expect(post("community outreach").must).toEqual([...onlySql, { skill: "community_outreach", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

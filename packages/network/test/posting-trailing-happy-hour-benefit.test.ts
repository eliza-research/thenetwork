import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["happy hour benefit", "happy hour benefit program", "happy hour provided benefit", "happy hour allowance benefit", "happy hour stipend benefit", "happy hour coverage benefit", "happy hour perk benefit program", "happy hour access benefit program", "happy hour benefit provided", "employee happy hour benefit", "happy hour benefit program provided", "happy hour benefits", "happy hour benefit included", "happy hour benefit package", "includes happy hour benefit", "free happy hour benefit", "happy hour benefit-program", "happy-hour benefit-program", "happy hour benefit plan", "happy hour benefit offered"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["happy hour benefits program", "happy hour-benefit", "happy-hour benefit", "happy-hour-benefit", "happy hour-benefit program", "happy hour benefits package", "employee happy hour benefits", "happy hour benefits included", "happy-hour benefits", "happy hour benefits plan", "happy hour benefits offered", "includes happy hour benefits", "free happy hour benefits", "a happy hour benefit", "the happy hour benefit", "(happy hour benefit)", "happy hour benefit?", "happy hour benefit:", "happy hour benefits program provided", "happy\u2013hour benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("happy hour benefit.").must).toEqual(onlySql);
  expect(post("happy  hour benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("recruiting coordination").must).toEqual([...onlySql, { skill: "recruiting_coordination", level: 2 }]);
  expect(post("community outreach").must).toEqual([...onlySql, { skill: "community_outreach", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

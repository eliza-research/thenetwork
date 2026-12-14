import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["hiking club benefit", "hiking club benefit program", "hiking club provided benefit", "hiking club allowance benefit", "hiking club stipend benefit", "hiking club coverage benefit", "hiking club perk benefit program", "hiking club access benefit program", "hiking club benefit provided", "employee hiking club benefit", "hiking club benefit program provided", "hiking club benefits", "hiking club benefit included", "hiking club benefit package", "includes hiking club benefit", "free hiking club benefit", "hiking club benefit-program", "hiking-club benefit-program", "hiking club benefit plan", "hiking club benefit offered", "hiking club benefits program", "hiking club-benefit", "hiking-club benefit", "hiking-club-benefit", "hiking club-benefit program", "hiking club benefits package", "employee hiking club benefits", "hiking club benefits included"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["hiking-club benefits", "hiking club benefits plan", "hiking club benefits offered", "includes hiking club benefits", "free hiking club benefits", "a hiking club benefit", "the hiking club benefit", "(hiking club benefit)", "hiking club benefit?", "hiking club benefit:", "hiking club benefits program provided", "hiking\u2013club benefit", "a hiking club benefits", "the hiking club benefits", "free hiking club benefits program", "includes hiking club benefit program", "free hiking club benefit program", "hiking club benefit available", "hiking club benefits available", "employee hiking club benefits program", "our hiking club benefit", "with hiking club benefit", "hiking club\u2013benefit", "hiking club benefit for employees", "hiking club benefits for employees", "hiking club benefit for all employees", "hiking club benefits for all employees"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("hiking club benefit.").must).toEqual(onlySql);
  expect(post("hiking  club benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("recruiting coordination").must).toEqual([...onlySql, { skill: "recruiting_coordination", level: 2 }]);
  expect(post("community outreach").must).toEqual([...onlySql, { skill: "community_outreach", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["office party benefit", "office party benefit program", "office party provided benefit", "office party allowance benefit", "office party stipend benefit", "office party coverage benefit", "office party perk benefit program", "office party access benefit program", "office party benefit provided", "employee office party benefit", "office party benefit program provided", "office party benefits", "office party benefit included", "office party benefit package", "includes office party benefit", "free office party benefit", "office party benefit-program", "office-party benefit-program", "office party benefit plan", "office party benefit offered"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["office party benefits program", "office party-benefit", "office-party benefit", "office-party-benefit", "office party-benefit program", "office party benefits package", "employee office party benefits", "office party benefits included", "office-party benefits", "office party benefits plan", "office party benefits offered", "includes office party benefits", "free office party benefits", "a office party benefit", "the office party benefit", "(office party benefit)", "office party benefit?", "office party benefit:", "office party benefits program provided", "office\u2013party benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("office party benefit.").must).toEqual(onlySql);
  expect(post("office  party benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("recruiting coordination").must).toEqual([...onlySql, { skill: "recruiting_coordination", level: 2 }]);
  expect(post("community outreach").must).toEqual([...onlySql, { skill: "community_outreach", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

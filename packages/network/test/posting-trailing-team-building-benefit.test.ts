import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["team building benefit", "team building benefit program", "team building provided benefit", "team building allowance benefit", "team building stipend benefit", "team building coverage benefit", "team building perk benefit program", "team building access benefit program", "team building benefit provided", "employee team building benefit", "team building benefit program provided", "team building benefits", "team building benefit included", "team building benefit package", "includes team building benefit", "free team building benefit", "team building benefit-program", "team-building benefit-program", "team building benefit plan", "team building benefit offered", "team building benefits program", "team building-benefit", "team-building benefit", "team-building-benefit", "team building-benefit program", "team building benefits package", "employee team building benefits", "team building benefits included", "team-building benefits", "team building benefits plan", "team building benefits offered", "includes team building benefits", "free team building benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["a team building benefit", "the team building benefit", "(team building benefit)", "team building benefit?", "team building benefit:", "team building benefits program provided", "team\u2013building benefit", "a team building benefits", "the team building benefits", "free team building benefits program", "includes team building benefit program", "free team building benefit program", "team building benefit available", "team building benefits available", "employee team building benefits program", "our team building benefit", "with team building benefit", "team building\u2013benefit", "team building benefit for employees", "team building benefits for employees", "team building benefit for all employees", "team building benefits for all employees", "team building benefit for staff", "team building benefits for staff", "team building benefit for all staff", "team building benefits for all staff", "team\u2014building benefit", "team building\u2014benefit", "team\u2014building benefits", "team building\u2014benefits", "team\u2013building benefits", "team building\u2013benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("team building benefit.").must).toEqual(onlySql);
  expect(post("team  building benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("recruiting coordination").must).toEqual([...onlySql, { skill: "recruiting_coordination", level: 2 }]);
  expect(post("community outreach").must).toEqual([...onlySql, { skill: "community_outreach", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

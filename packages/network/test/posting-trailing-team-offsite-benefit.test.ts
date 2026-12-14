import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["team offsite benefit", "team offsite benefit program", "team offsite provided benefit", "team offsite allowance benefit", "team offsite stipend benefit", "team offsite coverage benefit", "team offsite perk benefit program", "team offsite access benefit program", "team offsite benefit provided", "employee team offsite benefit", "team offsite benefit program provided", "team offsite benefits", "team offsite benefit included", "team offsite benefit package", "includes team offsite benefit", "free team offsite benefit", "team offsite benefit-program", "team-offsite benefit-program", "team offsite benefit plan", "team offsite benefit offered", "team offsite benefits program", "team offsite-benefit", "team-offsite benefit", "team-offsite-benefit", "team offsite-benefit program", "team offsite benefits package", "employee team offsite benefits", "team offsite benefits included"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["team-offsite benefits", "team offsite benefits plan", "team offsite benefits offered", "includes team offsite benefits", "free team offsite benefits", "a team offsite benefit", "the team offsite benefit", "(team offsite benefit)", "team offsite benefit?", "team offsite benefit:", "team offsite benefits program provided", "team\u2013offsite benefit", "a team offsite benefits", "the team offsite benefits", "free team offsite benefits program", "includes team offsite benefit program", "free team offsite benefit program", "team offsite benefit available", "team offsite benefits available", "employee team offsite benefits program", "our team offsite benefit", "with team offsite benefit", "team offsite\u2013benefit", "team offsite benefit for employees", "team offsite benefits for employees", "team offsite benefit for all employees", "team offsite benefits for all employees"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("team offsite benefit.").must).toEqual(onlySql);
  expect(post("team  offsite benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("recruiting coordination").must).toEqual([...onlySql, { skill: "recruiting_coordination", level: 2 }]);
  expect(post("community outreach").must).toEqual([...onlySql, { skill: "community_outreach", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

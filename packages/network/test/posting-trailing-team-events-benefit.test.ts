import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["team events benefit", "team events benefit program", "team events provided benefit", "team events allowance benefit", "team events stipend benefit", "team events coverage benefit", "team events perk benefit program", "team events access benefit program", "team events benefit provided", "employee team events benefit", "team events benefit program provided", "team events benefits", "team events benefit included", "team events benefit package", "includes team events benefit", "free team events benefit", "team events benefit-program", "team-events benefit-program", "team events benefit plan", "team events benefit offered", "team events benefits program", "team events-benefit", "team-events benefit", "team-events-benefit", "team events-benefit program", "team events benefits package", "employee team events benefits", "team events benefits included"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["team-events benefits", "team events benefits plan", "team events benefits offered", "includes team events benefits", "free team events benefits", "a team events benefit", "the team events benefit", "(team events benefit)", "team events benefit?", "team events benefit:", "team events benefits program provided", "team\u2013events benefit", "a team events benefits", "the team events benefits", "free team events benefits program", "includes team events benefit program", "free team events benefit program", "team events benefit available", "team events benefits available", "employee team events benefits program", "our team events benefit", "with team events benefit", "team events\u2013benefit", "team events benefit for employees", "team events benefits for employees", "team events benefit for all employees", "team events benefits for all employees"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("team events benefit.").must).toEqual(onlySql);
  expect(post("team  events benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("recruiting coordination").must).toEqual([...onlySql, { skill: "recruiting_coordination", level: 2 }]);
  expect(post("community outreach").must).toEqual([...onlySql, { skill: "community_outreach", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

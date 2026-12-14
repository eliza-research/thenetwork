import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["social events benefit", "social events benefit program", "social events provided benefit", "social events allowance benefit", "social events stipend benefit", "social events coverage benefit", "social events perk benefit program", "social events access benefit program", "social events benefit provided", "employee social events benefit", "social events benefit program provided", "social events benefits", "social events benefit included", "social events benefit package", "includes social events benefit", "free social events benefit", "social events benefit-program", "social-events benefit-program", "social events benefit plan", "social events benefit offered", "social events benefits program", "social events-benefit", "social-events benefit", "social-events-benefit", "social events-benefit program", "social events benefits package", "employee social events benefits", "social events benefits included"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["social-events benefits", "social events benefits plan", "social events benefits offered", "includes social events benefits", "free social events benefits", "a social events benefit", "the social events benefit", "(social events benefit)", "social events benefit?", "social events benefit:", "social events benefits program provided", "social\u2013events benefit", "a social events benefits", "the social events benefits", "free social events benefits program", "includes social events benefit program", "free social events benefit program", "social events benefit available", "social events benefits available", "employee social events benefits program", "our social events benefit", "with social events benefit", "social events\u2013benefit", "social events benefit for employees", "social events benefits for employees", "social events benefit for all employees", "social events benefits for all employees"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("social events benefit.").must).toEqual(onlySql);
  expect(post("social  events benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("recruiting coordination").must).toEqual([...onlySql, { skill: "recruiting_coordination", level: 2 }]);
  expect(post("community outreach").must).toEqual([...onlySql, { skill: "community_outreach", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["sports league benefit", "sports league benefit program", "sports league provided benefit", "sports league allowance benefit", "sports league stipend benefit", "sports league coverage benefit", "sports league perk benefit program", "sports league access benefit program", "sports league benefit provided", "employee sports league benefit", "sports league benefit program provided", "sports league benefits", "sports league benefit included", "sports league benefit package", "includes sports league benefit", "free sports league benefit", "sports league benefit-program", "sports-league benefit-program", "sports league benefit plan", "sports league benefit offered", "sports league benefits program", "sports league-benefit", "sports-league benefit", "sports-league-benefit", "sports league-benefit program", "sports league benefits package", "employee sports league benefits", "sports league benefits included"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["sports-league benefits", "sports league benefits plan", "sports league benefits offered", "includes sports league benefits", "free sports league benefits", "a sports league benefit", "the sports league benefit", "(sports league benefit)", "sports league benefit?", "sports league benefit:", "sports league benefits program provided", "sports\u2013league benefit", "a sports league benefits", "the sports league benefits", "free sports league benefits program", "includes sports league benefit program", "free sports league benefit program", "sports league benefit available", "sports league benefits available", "employee sports league benefits program", "our sports league benefit", "with sports league benefit", "sports league\u2013benefit", "sports league benefit for employees", "sports league benefits for employees", "sports league benefit for all employees", "sports league benefits for all employees"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("sports league benefit.").must).toEqual(onlySql);
  expect(post("sports  league benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("recruiting coordination").must).toEqual([...onlySql, { skill: "recruiting_coordination", level: 2 }]);
  expect(post("community outreach").must).toEqual([...onlySql, { skill: "community_outreach", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

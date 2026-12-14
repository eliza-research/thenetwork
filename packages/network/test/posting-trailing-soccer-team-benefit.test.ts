import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["soccer team benefit", "soccer team benefit program", "soccer team provided benefit", "soccer team allowance benefit", "soccer team stipend benefit", "soccer team coverage benefit", "soccer team perk benefit program", "soccer team access benefit program", "soccer team benefit provided", "employee soccer team benefit", "soccer team benefit program provided", "soccer team benefits", "soccer team benefit included", "soccer team benefit package", "includes soccer team benefit", "free soccer team benefit", "soccer team benefit-program", "soccer-team benefit-program", "soccer team benefit plan", "soccer team benefit offered", "soccer team benefits program", "soccer team-benefit", "soccer-team benefit", "soccer-team-benefit", "soccer team-benefit program", "soccer team benefits package", "employee soccer team benefits", "soccer team benefits included"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["soccer-team benefits", "soccer team benefits plan", "soccer team benefits offered", "includes soccer team benefits", "free soccer team benefits", "a soccer team benefit", "the soccer team benefit", "(soccer team benefit)", "soccer team benefit?", "soccer team benefit:", "soccer team benefits program provided", "soccer\u2013team benefit", "a soccer team benefits", "the soccer team benefits", "free soccer team benefits program", "includes soccer team benefit program", "free soccer team benefit program", "soccer team benefit available", "soccer team benefits available", "employee soccer team benefits program", "our soccer team benefit", "with soccer team benefit", "soccer team\u2013benefit", "soccer team benefit for employees", "soccer team benefits for employees", "soccer team benefit for all employees", "soccer team benefits for all employees"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("soccer team benefit.").must).toEqual(onlySql);
  expect(post("soccer  team benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("recruiting coordination").must).toEqual([...onlySql, { skill: "recruiting_coordination", level: 2 }]);
  expect(post("community outreach").must).toEqual([...onlySql, { skill: "community_outreach", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

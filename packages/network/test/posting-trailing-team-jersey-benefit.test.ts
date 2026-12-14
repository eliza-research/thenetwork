import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["team jersey benefit", "team jersey benefit program", "team jersey provided benefit", "team jersey allowance benefit", "team jersey stipend benefit", "team jersey coverage benefit", "team jersey perk benefit program", "team jersey access benefit program", "team jersey benefit provided", "employee team jersey benefit", "team jersey benefit program provided", "team jersey benefits", "team jersey benefit included", "team jersey benefit package", "includes team jersey benefit", "free team jersey benefit", "team jersey benefit-program", "team-jersey benefit-program", "team jersey benefit plan", "team jersey benefit offered", "team jersey benefits program", "team jersey-benefit", "team-jersey benefit", "team-jersey-benefit", "team jersey-benefit program", "team jersey benefits package", "employee team jersey benefits", "team jersey benefits included", "team-jersey benefits", "team jersey benefits plan", "team jersey benefits offered", "includes team jersey benefits", "free team jersey benefits", "a team jersey benefit", "the team jersey benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["(team jersey benefit)", "team jersey benefit?", "team jersey benefit:", "team jersey benefits program provided", "team\u2013jersey benefit", "a team jersey benefits", "the team jersey benefits", "free team jersey benefits program", "includes team jersey benefit program", "free team jersey benefit program", "team jersey benefit available", "team jersey benefits available", "employee team jersey benefits program", "our team jersey benefit", "with team jersey benefit", "team jersey\u2013benefit", "team jersey benefit for employees", "team jersey benefits for employees", "team jersey benefit for all employees", "team jersey benefits for all employees", "team jersey benefit for staff", "team jersey benefits for staff", "team jersey benefit for all staff", "team jersey benefits for all staff", "team\u2014jersey benefit", "team jersey\u2014benefit", "team\u2014jersey benefits", "team jersey\u2014benefits", "team\u2013jersey benefits", "team jersey\u2013benefits", "team jersey-benefits", "team-jersey-benefits", "team jersey-benefits program", "team-jersey benefits program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("team jersey benefit.").must).toEqual(onlySql);
  expect(post("team  jersey benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("recruiting coordination").must).toEqual([...onlySql, { skill: "recruiting_coordination", level: 2 }]);
  expect(post("community outreach").must).toEqual([...onlySql, { skill: "community_outreach", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

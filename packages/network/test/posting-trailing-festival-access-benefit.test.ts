import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["festival access benefit", "festival access benefit program", "festival access provided benefit", "festival access allowance benefit", "festival access stipend benefit", "festival access coverage benefit", "festival access perk benefit program", "festival access access benefit program", "festival access benefit provided", "employee festival access benefit", "festival access benefit program provided", "festival access benefits", "festival access benefit included", "festival access benefit package", "includes festival access benefit", "free festival access benefit", "festival access benefit-program", "festival-access benefit-program", "festival access benefit plan", "festival access benefit offered", "festival access benefits program", "festival access-benefit", "festival-access benefit", "festival-access-benefit", "festival access-benefit program", "festival access benefits package", "employee festival access benefits", "festival access benefits included", "festival-access benefits", "festival access benefits plan", "festival access benefits offered", "includes festival access benefits", "free festival access benefits", "a festival access benefit", "the festival access benefit", "(festival access benefit)", "festival access benefit?", "festival access benefit:", "festival\u2013access benefit", "a festival access benefits", "the festival access benefits", "free festival access benefits program", "includes festival access benefit program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["free festival access benefit program", "festival access benefit available", "festival access benefits available", "our festival access benefit", "with festival access benefit", "festival access\u2013benefit", "festival access benefit for employees", "festival access benefits for employees", "festival access benefit for staff", "festival access benefits for staff", "festival access benefit for all staff", "festival access benefits for all staff", "festival\u2014access benefit", "festival access\u2014benefit", "festival\u2014access benefits", "festival access\u2014benefits", "festival\u2013access benefits", "festival access\u2013benefits", "festival access-benefits", "festival-access-benefits", "festival access-benefits program", "festival-access benefits program", "festival access benefit for all employees", "festival access benefits for all employees", "festival-access benefit program", "festival-access benefit plan", "festival-access benefits plan", "festival access benefit programs", "festival access benefits programs", "festival access benefits-program", "festival\u2013access benefit program", "festival\u2014access benefit program", "a festival access benefit program", "the festival access benefit program", "a festival access benefits program", "festival\u2013access\u2013benefit", "festival\u2013access\u2013benefits", "festival\u2014access\u2014benefit", "festival access benefit for team", "festival access benefits for team", "festival access benefit for the team", "festival access benefits for the team"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("festival access benefit.").must).toEqual(onlySql);
  expect(post("festival  access benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("recruiting coordination").must).toEqual([...onlySql, { skill: "recruiting_coordination", level: 2 }]);
  expect(post("community outreach").must).toEqual([...onlySql, { skill: "community_outreach", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

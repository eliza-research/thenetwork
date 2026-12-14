import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["theater access benefit", "theater access benefit program", "theater access provided benefit", "theater access allowance benefit", "theater access stipend benefit", "theater access coverage benefit", "theater access perk benefit program", "theater access access benefit program", "theater access benefit provided", "employee theater access benefit", "theater access benefit program provided", "theater access benefits", "theater access benefit included", "theater access benefit package", "includes theater access benefit", "free theater access benefit", "theater access benefit-program", "theater-access benefit-program", "theater access benefit plan", "theater access benefit offered", "theater access benefits program", "theater access-benefit", "theater-access benefit", "theater-access-benefit", "theater access-benefit program", "theater access benefits package", "employee theater access benefits", "theater access benefits included", "theater-access benefits", "theater access benefits plan", "theater access benefits offered", "includes theater access benefits", "free theater access benefits", "a theater access benefit", "the theater access benefit", "(theater access benefit)", "theater access benefit?", "theater access benefit:", "theater access benefits program provided", "theater\u2013access benefit", "a theater access benefits", "the theater access benefits", "free theater access benefits program", "includes theater access benefit program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["free theater access benefit program", "theater access benefit available", "theater access benefits available", "employee theater access benefits program", "our theater access benefit", "with theater access benefit", "theater access\u2013benefit", "theater access benefit for employees", "theater access benefits for employees", "theater access benefit for all employees", "theater access benefit for staff", "theater access benefits for staff", "theater access benefit for all staff", "theater access benefits for all staff", "theater\u2014access benefit", "theater access\u2014benefit", "theater\u2014access benefits", "theater access\u2014benefits", "theater\u2013access benefits", "theater access\u2013benefits", "theater access-benefits", "theater-access-benefits", "theater access-benefits program", "theater-access benefits program", "theater access benefits for all employees", "theater-access benefit program", "theater-access benefit plan", "theater-access benefits plan", "theater access benefit programs", "theater access benefits programs", "theater access benefits-program", "theater\u2013access benefit program", "theater\u2014access benefit program", "a theater access benefit program", "the theater access benefit program", "a theater access benefits program", "theater\u2013access\u2013benefit", "theater\u2013access\u2013benefits", "theater\u2014access\u2014benefit", "theater access benefit for team", "theater access benefits for team", "theater access benefit for the team", "theater access benefits for the team"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("theater access benefit.").must).toEqual(onlySql);
  expect(post("theater  access benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("recruiting coordination").must).toEqual([...onlySql, { skill: "recruiting_coordination", level: 2 }]);
  expect(post("community outreach").must).toEqual([...onlySql, { skill: "community_outreach", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

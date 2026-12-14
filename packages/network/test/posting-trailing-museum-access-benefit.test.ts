import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["museum access benefit", "museum access benefit program", "museum access provided benefit", "museum access allowance benefit", "museum access stipend benefit", "museum access coverage benefit", "museum access perk benefit program", "museum access access benefit program", "museum access benefit provided", "employee museum access benefit", "museum access benefit program provided", "museum access benefits", "museum access benefit included", "museum access benefit package", "includes museum access benefit", "free museum access benefit", "museum access benefit-program", "museum-access benefit-program", "museum access benefit plan", "museum access benefit offered", "museum access benefits program", "museum access-benefit", "museum-access benefit", "museum-access-benefit", "museum access-benefit program", "museum access benefits package", "employee museum access benefits", "museum access benefits included", "museum-access benefits", "museum access benefits plan", "museum access benefits offered", "includes museum access benefits", "free museum access benefits", "a museum access benefit", "the museum access benefit", "(museum access benefit)", "museum access benefit?", "museum access benefit:", "museum access benefits program provided", "museum\u2013access benefit", "a museum access benefits", "the museum access benefits", "free museum access benefits program", "includes museum access benefit program", "including museum access benefit", "including museum access benefits", "includes a museum access benefit", "includes the museum access benefit", "including a museum access benefit", "including the museum access benefit", "your museum access benefit", "museum access benefit packages", "museum access benefit plans", "museum access benefits packages", "museum access benefits plans", "museum access benefit for everyone", "museum access benefits for everyone", "museum access benefit for members", "museum access benefit for workers", "museum\u2014access\u2014benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["free museum access benefit program", "museum access benefit available", "museum access benefits available", "employee museum access benefits program", "our museum access benefit", "with museum access benefit", "museum access\u2013benefit", "museum access benefit for employees", "museum access benefits for employees", "museum access benefit for all employees", "museum access benefits for all employees", "museum access benefit for staff", "museum access benefits for staff", "museum access benefit for all staff", "museum access benefits for all staff", "museum\u2014access benefit", "museum access\u2014benefit", "museum\u2014access benefits", "museum access\u2014benefits", "museum\u2013access benefits", "museum access\u2013benefits", "museum access-benefits", "museum-access-benefits", "museum access-benefits program", "museum-access benefits program", "museum-access benefit program", "museum-access benefit plan", "museum-access benefits plan", "museum access benefit programs", "museum access benefits programs", "museum access benefits-program", "museum\u2013access benefit program", "museum\u2014access benefit program", "a museum access benefit program", "the museum access benefit program", "a museum access benefits program", "museum\u2013access\u2013benefit", "museum\u2013access\u2013benefits", "museum\u2014access\u2014benefit", "museum access benefit for team", "museum access benefits for team", "museum access benefit for the team", "museum access benefits for the team"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("museum access benefit.").must).toEqual(onlySql);
  expect(post("museum  access benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("recruiting coordination").must).toEqual([...onlySql, { skill: "recruiting_coordination", level: 2 }]);
  expect(post("community outreach").must).toEqual([...onlySql, { skill: "community_outreach", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

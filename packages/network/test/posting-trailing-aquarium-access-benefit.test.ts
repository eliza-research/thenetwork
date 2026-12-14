import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["aquarium access benefit", "aquarium access benefit program", "aquarium access provided benefit", "aquarium access allowance benefit", "aquarium access stipend benefit", "aquarium access coverage benefit", "aquarium access perk benefit program", "aquarium access access benefit program", "aquarium access benefit provided", "employee aquarium access benefit", "aquarium access benefit program provided", "aquarium access benefits", "aquarium access benefit included", "aquarium access benefit package", "includes aquarium access benefit", "free aquarium access benefit", "aquarium access benefit-program", "aquarium-access benefit-program", "aquarium access benefit plan", "aquarium access benefit offered", "aquarium access benefits program", "aquarium access-benefit", "aquarium-access benefit", "aquarium-access-benefit", "aquarium access-benefit program", "aquarium access benefits package", "employee aquarium access benefits", "aquarium access benefits included", "aquarium-access benefits", "aquarium access benefits plan", "aquarium access benefits offered", "includes aquarium access benefits", "free aquarium access benefits", "a aquarium access benefit", "the aquarium access benefit", "(aquarium access benefit)", "aquarium access benefit?", "aquarium access benefit:", "aquarium\u2013access benefit", "a aquarium access benefits", "the aquarium access benefits", "free aquarium access benefits program", "includes aquarium access benefit program", "aquarium access benefit for team members", "aquarium access benefit for colleagues", "aquarium access benefits for colleagues", "aquarium access benefit for teammates", "aquarium access benefits for teammates", "aquarium access benefit for workers", "aquarium access benefits for workers", "aquarium access benefit for all workers", "aquarium access benefit for personnel", "aquarium access benefits for personnel", "including aquarium access benefit", "including aquarium access benefits", "includes a aquarium access benefit", "includes the aquarium access benefit", "aquarium access benefit packages", "aquarium access benefits packages", "aquarium access benefit for everyone", "aquarium access benefit for members"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["free aquarium access benefit program", "aquarium access benefit available", "aquarium access benefits available", "our aquarium access benefit", "with aquarium access benefit", "aquarium access\u2013benefit", "aquarium access benefit for employees", "aquarium access benefits for employees", "aquarium access benefit for staff", "aquarium access benefits for staff", "aquarium access benefit for all staff", "aquarium access benefits for all staff", "aquarium\u2014access benefit", "aquarium access\u2014benefit", "aquarium\u2014access benefits", "aquarium access\u2014benefits", "aquarium\u2013access benefits", "aquarium access\u2013benefits", "aquarium access-benefits", "aquarium-access-benefits", "aquarium access-benefits program", "aquarium-access benefits program", "aquarium access benefit for all employees", "aquarium access benefits for all employees", "aquarium-access benefit program", "aquarium-access benefit plan", "aquarium-access benefits plan", "aquarium access benefit programs", "aquarium access benefits programs", "aquarium access benefits-program", "aquarium\u2013access benefit program", "aquarium\u2014access benefit program", "a aquarium access benefit program", "the aquarium access benefit program", "a aquarium access benefits program", "aquarium\u2013access\u2013benefit", "aquarium\u2013access\u2013benefits", "aquarium\u2014access\u2014benefit", "aquarium access benefit for team", "aquarium access benefits for team", "aquarium access benefit for the team", "aquarium access benefits for the team"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("aquarium access benefit.").must).toEqual(onlySql);
  expect(post("aquarium  access benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("recruiting coordination").must).toEqual([...onlySql, { skill: "recruiting_coordination", level: 2 }]);
  expect(post("community outreach").must).toEqual([...onlySql, { skill: "community_outreach", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

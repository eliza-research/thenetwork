import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["zoo access benefit", "zoo access benefit program", "zoo access provided benefit", "zoo access allowance benefit", "zoo access stipend benefit", "zoo access coverage benefit", "zoo access perk benefit program", "zoo access access benefit program", "zoo access benefit provided", "employee zoo access benefit", "zoo access benefit program provided", "zoo access benefits", "zoo access benefit included", "zoo access benefit package", "includes zoo access benefit", "free zoo access benefit", "zoo access benefit-program", "zoo-access benefit-program", "zoo access benefit plan", "zoo access benefit offered", "zoo access benefits program", "zoo access-benefit", "zoo-access benefit", "zoo-access-benefit", "zoo access-benefit program", "zoo access benefits package", "employee zoo access benefits", "zoo access benefits included", "zoo-access benefits", "zoo access benefits plan", "zoo access benefits offered", "includes zoo access benefits", "free zoo access benefits", "a zoo access benefit", "the zoo access benefit", "(zoo access benefit)", "zoo access benefit?", "zoo access benefit:", "zoo access benefits program provided", "zoo\u2013access benefit", "a zoo access benefits", "the zoo access benefits", "free zoo access benefits program", "includes zoo access benefit program", "zoo access benefit for team members", "zoo access benefits for team members", "zoo access benefit for the team members", "zoo access benefits for the team members", "zoo access benefit for all team members", "zoo access benefit for colleagues", "zoo access benefits for colleagues", "zoo access benefit for teammates", "zoo access benefits for teammates", "zoo access benefit for workers", "zoo access benefits for workers", "zoo access benefit for all workers", "zoo access benefit for personnel", "zoo access benefits for personnel", "including zoo access benefit", "including zoo access benefits", "includes a zoo access benefit", "includes the zoo access benefit", "zoo access benefit packages", "zoo access benefits packages", "zoo access benefit for everyone", "zoo access benefit for members"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["free zoo access benefit program", "zoo access benefit available", "zoo access benefits available", "employee zoo access benefits program", "our zoo access benefit", "with zoo access benefit", "zoo access\u2013benefit", "zoo access benefit for employees", "zoo access benefits for employees", "zoo access benefit for all employees", "zoo access benefits for all employees", "zoo access benefit for staff", "zoo access benefits for staff", "zoo access benefit for all staff", "zoo access benefits for all staff", "zoo\u2014access benefit", "zoo access\u2014benefit", "zoo\u2014access benefits", "zoo access\u2014benefits", "zoo\u2013access benefits", "zoo access\u2013benefits", "zoo access-benefits", "zoo-access-benefits", "zoo access-benefits program", "zoo-access benefits program", "zoo-access benefit program", "zoo-access benefit plan", "zoo-access benefits plan", "zoo access benefit programs", "zoo access benefits programs", "zoo access benefits-program", "zoo\u2013access benefit program", "zoo\u2014access benefit program", "a zoo access benefit program", "the zoo access benefit program", "a zoo access benefits program", "zoo\u2013access\u2013benefit", "zoo\u2013access\u2013benefits", "zoo\u2014access\u2014benefit", "zoo access benefit for team", "zoo access benefits for team", "zoo access benefit for the team", "zoo access benefits for the team"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("zoo access benefit.").must).toEqual(onlySql);
  expect(post("zoo  access benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("recruiting coordination").must).toEqual([...onlySql, { skill: "recruiting_coordination", level: 2 }]);
  expect(post("community outreach").must).toEqual([...onlySql, { skill: "community_outreach", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

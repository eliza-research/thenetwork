import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["visitor pass benefit", "visitor pass benefit program", "visitor pass provided benefit", "visitor pass allowance benefit", "visitor pass stipend benefit", "visitor pass coverage benefit", "visitor pass perk benefit program", "visitor pass access benefit program", "visitor pass benefit provided", "employee visitor pass benefit", "visitor pass benefit program provided", "visitor pass benefits", "visitor pass benefit included", "visitor pass benefit package", "includes visitor pass benefit", "free visitor pass benefit", "visitor pass benefit-program", "visitor-pass benefit-program", "visitor pass benefit plan", "visitor pass benefit offered", "visitor pass benefits program", "visitor pass-benefit", "visitor-pass benefit", "visitor-pass-benefit", "visitor pass-benefit program", "visitor pass benefits package", "employee visitor pass benefits", "visitor pass benefits included", "visitor-pass benefits", "visitor pass benefits plan", "visitor pass benefits offered", "includes visitor pass benefits", "free visitor pass benefits", "a visitor pass benefit", "the visitor pass benefit", "(visitor pass benefit)", "visitor pass benefit?", "visitor pass benefit:", "visitor pass benefits program provided", "visitor\u2013pass benefit", "a visitor pass benefits", "the visitor pass benefits", "free visitor pass benefits program", "includes visitor pass benefit program", "free visitor pass benefit program", "visitor pass benefit available", "visitor pass benefits available", "employee visitor pass benefits program", "our visitor pass benefit", "with visitor pass benefit", "visitor pass\u2013benefit", "visitor pass benefit for employees", "visitor pass benefit for team members", "visitor pass benefits for team members", "visitor pass benefit for colleagues", "visitor pass benefits for colleagues", "visitor pass benefit for teammates", "visitor pass benefits for teammates", "visitor pass benefits for workers", "visitor pass benefit for all workers", "visitor pass benefit for personnel", "visitor pass benefits for personnel"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["visitor pass benefits for employees", "visitor pass benefit for all employees", "visitor pass benefits for all employees", "visitor pass benefit for staff", "visitor pass benefits for staff", "visitor pass benefit for all staff", "visitor pass benefits for all staff", "visitor\u2014pass benefit", "visitor pass\u2014benefit", "visitor\u2014pass benefits", "visitor pass\u2014benefits", "visitor\u2013pass benefits", "visitor pass\u2013benefits", "visitor pass-benefits", "visitor-pass-benefits", "visitor pass-benefits program", "visitor-pass benefits program", "visitor-pass benefit program", "visitor-pass benefit plan", "visitor-pass benefits plan", "visitor pass benefit programs", "visitor pass benefits programs", "visitor pass benefits-program", "visitor\u2013pass benefit program", "visitor\u2014pass benefit program", "a visitor pass benefit program", "the visitor pass benefit program", "a visitor pass benefits program", "visitor\u2013pass\u2013benefit", "visitor\u2013pass\u2013benefits", "visitor\u2014pass\u2014benefit", "visitor pass benefit for team", "visitor pass benefits for team", "visitor pass benefit for the team", "visitor pass benefits for the team", "including visitor pass benefit", "including visitor pass benefits", "includes a visitor pass benefit", "includes the visitor pass benefit", "including a visitor pass benefit", "including the visitor pass benefit", "your visitor pass benefit", "visitor pass benefit packages", "visitor pass benefit plans", "visitor pass benefits packages", "visitor pass benefits plans", "visitor pass benefit for everyone", "visitor pass benefits for everyone", "visitor pass benefit for members", "visitor pass benefit for workers", "visitor\u2014pass\u2014benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("visitor pass benefit.").must).toEqual(onlySql);
  expect(post("visitor  pass benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("recruiting coordination").must).toEqual([...onlySql, { skill: "recruiting_coordination", level: 2 }]);
  expect(post("community outreach").must).toEqual([...onlySql, { skill: "community_outreach", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

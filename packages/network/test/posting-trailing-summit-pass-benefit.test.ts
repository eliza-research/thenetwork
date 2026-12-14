import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["summit pass benefit", "summit pass benefit program", "summit pass provided benefit", "summit pass allowance benefit", "summit pass stipend benefit", "summit pass coverage benefit", "summit pass perk benefit program", "summit pass access benefit program", "summit pass benefit provided", "employee summit pass benefit", "summit pass benefit program provided", "summit pass benefits", "summit pass benefit included", "summit pass benefit package", "includes summit pass benefit", "free summit pass benefit", "summit pass benefit-program", "summit-pass benefit-program", "summit pass benefit plan", "summit pass benefit offered", "summit pass benefits program", "summit pass-benefit", "summit-pass benefit", "summit-pass-benefit", "summit pass-benefit program", "summit pass benefits package", "employee summit pass benefits", "summit pass benefits included", "summit-pass benefits", "summit pass benefits plan", "summit pass benefits offered", "includes summit pass benefits", "free summit pass benefits", "a summit pass benefit", "the summit pass benefit", "(summit pass benefit)", "summit pass benefit?", "summit pass benefit:", "summit pass benefits program provided", "summit\u2013pass benefit", "a summit pass benefits", "the summit pass benefits", "free summit pass benefits program", "includes summit pass benefit program", "free summit pass benefit program", "summit pass benefit available", "summit pass benefits available", "employee summit pass benefits program", "our summit pass benefit", "with summit pass benefit", "summit pass\u2013benefit", "summit pass benefit for employees", "summit pass benefits for employees", "summit pass benefit for all employees", "summit pass benefits for all employees", "summit pass benefit for staff", "summit pass benefits for staff", "summit pass benefit for all staff", "summit pass benefits for all staff", "summit\u2014pass benefit", "summit pass\u2014benefit", "summit\u2014pass benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["summit pass\u2014benefits", "summit\u2013pass benefits", "summit pass\u2013benefits", "summit pass-benefits", "summit-pass-benefits", "summit pass-benefits program", "summit-pass benefits program", "summit-pass benefit program", "summit-pass benefit plan", "summit-pass benefits plan", "summit pass benefit programs", "summit pass benefits programs", "summit pass benefits-program", "summit\u2013pass benefit program", "summit\u2014pass benefit program", "a summit pass benefit program", "the summit pass benefit program", "a summit pass benefits program", "summit\u2013pass\u2013benefit", "summit\u2013pass\u2013benefits", "summit\u2014pass\u2014benefit", "summit pass benefit for team", "summit pass benefits for team", "summit pass benefit for the team", "summit pass benefits for the team", "including summit pass benefit", "including summit pass benefits", "includes a summit pass benefit", "includes the summit pass benefit", "including a summit pass benefit", "including the summit pass benefit", "your summit pass benefit", "summit pass benefit packages", "summit pass benefit plans", "summit pass benefits packages", "summit pass benefits plans", "summit pass benefit for everyone", "summit pass benefits for everyone", "summit pass benefit for members", "summit pass benefit for workers", "summit\u2014pass\u2014benefits", "summit pass benefit for team members", "summit pass benefits for team members", "summit pass benefit for the team members", "summit pass benefit for all team members", "summit pass benefit for colleagues", "summit pass benefits for colleagues", "summit pass benefit for teammates", "summit pass benefits for teammates", "summit pass benefits for workers", "summit pass benefit for all workers", "summit pass benefit for personnel", "summit pass benefits for personnel", "summit pass benefits for all workers", "summit pass benefit for all colleagues", "summit pass benefits for all colleagues", "summit pass benefit for all teammates", "summit pass benefits for all teammates", "summit pass benefit for all personnel", "summit pass benefits for all personnel", "summit pass benefits for all members", "summit pass benefit for all members"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("summit pass benefit.").must).toEqual(onlySql);
  expect(post("summit  pass benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("recruiting coordination").must).toEqual([...onlySql, { skill: "recruiting_coordination", level: 2 }]);
  expect(post("community outreach").must).toEqual([...onlySql, { skill: "community_outreach", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

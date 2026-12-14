import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["garden pass benefit", "garden pass benefit program", "garden pass provided benefit", "garden pass allowance benefit", "garden pass stipend benefit", "garden pass coverage benefit", "garden pass perk benefit program", "garden pass access benefit program", "garden pass benefit provided", "employee garden pass benefit", "garden pass benefit program provided", "garden pass benefits", "garden pass benefit included", "garden pass benefit package", "includes garden pass benefit", "free garden pass benefit", "garden pass benefit-program", "garden-pass benefit-program", "garden pass benefit plan", "garden pass benefit offered", "garden pass benefits program", "garden pass-benefit", "garden-pass benefit", "garden-pass-benefit", "garden pass-benefit program", "garden pass benefits package", "employee garden pass benefits", "garden pass benefits included", "garden-pass benefits", "garden pass benefits plan", "garden pass benefits offered", "includes garden pass benefits", "free garden pass benefits", "a garden pass benefit", "the garden pass benefit", "(garden pass benefit)", "garden pass benefit?", "garden pass benefit:", "garden pass benefits program provided", "garden\u2013pass benefit", "a garden pass benefits", "the garden pass benefits", "free garden pass benefits program", "includes garden pass benefit program", "free garden pass benefit program", "garden pass benefit available", "garden pass benefits available", "employee garden pass benefits program", "our garden pass benefit", "with garden pass benefit", "garden pass\u2013benefit", "garden pass benefit for employees", "garden pass benefits for employees", "garden pass benefit for all employees", "garden pass benefits for all employees", "garden pass benefit for staff", "garden pass benefits for staff", "garden pass benefit for all staff", "garden pass benefits for all staff", "garden\u2014pass benefit", "garden pass\u2014benefit", "garden\u2014pass benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["garden pass\u2014benefits", "garden\u2013pass benefits", "garden pass\u2013benefits", "garden pass-benefits", "garden-pass-benefits", "garden pass-benefits program", "garden-pass benefits program", "garden-pass benefit program", "garden-pass benefit plan", "garden-pass benefits plan", "garden pass benefit programs", "garden pass benefits programs", "garden pass benefits-program", "garden\u2013pass benefit program", "garden\u2014pass benefit program", "a garden pass benefit program", "the garden pass benefit program", "a garden pass benefits program", "garden\u2013pass\u2013benefit", "garden\u2013pass\u2013benefits", "garden\u2014pass\u2014benefit", "garden pass benefit for team", "garden pass benefits for team", "garden pass benefit for the team", "garden pass benefits for the team", "including garden pass benefit", "including garden pass benefits", "includes a garden pass benefit", "includes the garden pass benefit", "including a garden pass benefit", "including the garden pass benefit", "your garden pass benefit", "garden pass benefit packages", "garden pass benefit plans", "garden pass benefits packages", "garden pass benefits plans", "garden pass benefit for everyone", "garden pass benefits for everyone", "garden pass benefit for members", "garden pass benefit for workers", "garden\u2014pass\u2014benefits", "garden pass benefit for team members", "garden pass benefits for team members", "garden pass benefit for the team members", "garden pass benefit for all team members", "garden pass benefit for colleagues", "garden pass benefits for colleagues", "garden pass benefit for teammates", "garden pass benefits for teammates", "garden pass benefits for workers", "garden pass benefit for all workers", "garden pass benefit for personnel", "garden pass benefits for personnel", "garden pass benefits for all workers", "garden pass benefit for all colleagues", "garden pass benefits for all colleagues", "garden pass benefit for all teammates", "garden pass benefits for all teammates", "garden pass benefit for all personnel", "garden pass benefits for all personnel", "garden pass benefits for all members", "garden pass benefit for all members"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("garden pass benefit.").must).toEqual(onlySql);
  expect(post("garden  pass benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("recruiting coordination").must).toEqual([...onlySql, { skill: "recruiting_coordination", level: 2 }]);
  expect(post("community outreach").must).toEqual([...onlySql, { skill: "community_outreach", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

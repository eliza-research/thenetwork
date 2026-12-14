import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["fair pass benefit", "fair pass benefit program", "fair pass provided benefit", "fair pass allowance benefit", "fair pass stipend benefit", "fair pass coverage benefit", "fair pass perk benefit program", "fair pass access benefit program", "fair pass benefit provided", "employee fair pass benefit", "fair pass benefit program provided", "fair pass benefits", "fair pass benefit included", "fair pass benefit package", "includes fair pass benefit", "free fair pass benefit", "fair pass benefit-program", "fair-pass benefit-program", "fair pass benefit plan", "fair pass benefit offered", "fair pass benefits program", "fair pass-benefit", "fair-pass benefit", "fair-pass-benefit", "fair pass-benefit program", "fair pass benefits package", "employee fair pass benefits", "fair pass benefits included", "fair-pass benefits", "fair pass benefits plan", "fair pass benefits offered", "includes fair pass benefits", "free fair pass benefits", "a fair pass benefit", "the fair pass benefit", "(fair pass benefit)", "fair pass benefit?", "fair pass benefit:", "fair pass benefits program provided", "fair\u2013pass benefit", "a fair pass benefits", "the fair pass benefits", "free fair pass benefits program", "includes fair pass benefit program", "free fair pass benefit program", "fair pass benefit available", "fair pass benefits available", "employee fair pass benefits program", "our fair pass benefit", "with fair pass benefit", "fair pass\u2013benefit", "fair pass benefit for employees", "fair pass benefits for employees", "fair pass benefit for all employees", "fair pass benefits for all employees", "fair pass benefit for staff", "fair pass benefits for staff", "fair pass benefit for all staff", "fair pass benefits for all staff", "fair\u2014pass benefit", "fair pass\u2014benefit", "fair\u2014pass benefits", "fair pass\u2014benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["fair\u2013pass benefits", "fair pass\u2013benefits", "fair pass-benefits", "fair-pass-benefits", "fair pass-benefits program", "fair-pass benefits program", "fair-pass benefit program", "fair-pass benefit plan", "fair-pass benefits plan", "fair pass benefit programs", "fair pass benefits programs", "fair pass benefits-program", "fair\u2013pass benefit program", "fair\u2014pass benefit program", "a fair pass benefit program", "the fair pass benefit program", "a fair pass benefits program", "fair\u2013pass\u2013benefit", "fair\u2013pass\u2013benefits", "fair\u2014pass\u2014benefit", "fair pass benefit for team", "fair pass benefits for team", "fair pass benefit for the team", "fair pass benefits for the team", "including fair pass benefit", "including fair pass benefits", "includes a fair pass benefit", "includes the fair pass benefit", "including a fair pass benefit", "including the fair pass benefit", "your fair pass benefit", "fair pass benefit packages", "fair pass benefit plans", "fair pass benefits packages", "fair pass benefits plans", "fair pass benefit for everyone", "fair pass benefits for everyone", "fair pass benefit for members", "fair pass benefit for workers", "fair\u2014pass\u2014benefits", "fair pass benefit for team members", "fair pass benefits for team members", "fair pass benefit for the team members", "fair pass benefits for the team members", "fair pass benefit for all team members", "fair pass benefit for colleagues", "fair pass benefits for colleagues", "fair pass benefit for teammates", "fair pass benefits for teammates", "fair pass benefits for workers", "fair pass benefit for all workers", "fair pass benefit for personnel", "fair pass benefits for personnel", "fair pass benefits for all workers", "fair pass benefits for all team members", "fair pass benefit for all colleagues", "fair pass benefits for all colleagues", "fair pass benefit for all teammates", "fair pass benefits for all teammates", "fair pass benefit for all personnel", "fair pass benefits for all personnel", "fair pass benefits for all members", "fair pass benefit for all members"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("fair pass benefit.").must).toEqual(onlySql);
  expect(post("fair  pass benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("recruiting coordination").must).toEqual([...onlySql, { skill: "recruiting_coordination", level: 2 }]);
  expect(post("community outreach").must).toEqual([...onlySql, { skill: "community_outreach", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["concert pass benefit", "concert pass benefit program", "concert pass provided benefit", "concert pass allowance benefit", "concert pass stipend benefit", "concert pass coverage benefit", "concert pass perk benefit program", "concert pass access benefit program", "concert pass benefit provided", "employee concert pass benefit", "concert pass benefit program provided", "concert pass benefits", "concert pass benefit included", "concert pass benefit package", "includes concert pass benefit", "free concert pass benefit", "concert pass benefit-program", "concert-pass benefit-program", "concert pass benefit plan", "concert pass benefit offered", "concert pass benefits program", "concert pass-benefit", "concert-pass benefit", "concert-pass-benefit", "concert pass-benefit program", "concert pass benefits package", "employee concert pass benefits", "concert pass benefits included", "concert-pass benefits", "concert pass benefits plan", "concert pass benefits offered", "includes concert pass benefits", "free concert pass benefits", "a concert pass benefit", "the concert pass benefit", "(concert pass benefit)", "concert pass benefit?", "concert pass benefit:", "concert pass benefits program provided", "concert\u2013pass benefit", "a concert pass benefits", "the concert pass benefits", "free concert pass benefits program", "includes concert pass benefit program", "free concert pass benefit program", "concert pass benefit available", "concert pass benefits available", "employee concert pass benefits program", "our concert pass benefit", "with concert pass benefit", "concert pass\u2013benefit", "concert pass benefit for employees", "concert pass benefits for employees", "concert pass benefit for all employees", "concert pass benefits for all employees", "concert pass benefit for staff", "concert pass benefits for staff", "concert pass benefit for all staff", "concert pass benefits for all staff", "concert\u2014pass benefit", "concert pass\u2014benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["concert\u2014pass benefits", "concert pass\u2014benefits", "concert\u2013pass benefits", "concert pass\u2013benefits", "concert pass-benefits", "concert-pass-benefits", "concert pass-benefits program", "concert-pass benefits program", "concert-pass benefit program", "concert-pass benefit plan", "concert-pass benefits plan", "concert pass benefit programs", "concert pass benefits programs", "concert pass benefits-program", "concert\u2013pass benefit program", "concert\u2014pass benefit program", "a concert pass benefit program", "the concert pass benefit program", "a concert pass benefits program", "concert\u2013pass\u2013benefit", "concert\u2013pass\u2013benefits", "concert\u2014pass\u2014benefit", "concert pass benefit for team", "concert pass benefits for team", "concert pass benefit for the team", "concert pass benefits for the team", "including concert pass benefit", "including concert pass benefits", "includes a concert pass benefit", "includes the concert pass benefit", "including a concert pass benefit", "including the concert pass benefit", "your concert pass benefit", "concert pass benefit packages", "concert pass benefit plans", "concert pass benefits packages", "concert pass benefits plans", "concert pass benefit for everyone", "concert pass benefits for everyone", "concert pass benefit for members", "concert pass benefit for workers", "concert\u2014pass\u2014benefits", "concert pass benefit for team members", "concert pass benefits for team members", "concert pass benefit for colleagues", "concert pass benefits for colleagues", "concert pass benefit for teammates", "concert pass benefits for teammates", "concert pass benefits for workers", "concert pass benefit for all workers", "concert pass benefit for personnel", "concert pass benefits for personnel", "concert pass benefits for all workers", "concert pass benefit for all colleagues", "concert pass benefits for all colleagues", "concert pass benefit for all teammates", "concert pass benefits for all teammates", "concert pass benefit for all personnel", "concert pass benefits for all personnel", "concert pass benefits for all members", "concert pass benefit for all members"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("concert pass benefit.").must).toEqual(onlySql);
  expect(post("concert  pass benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("recruiting coordination").must).toEqual([...onlySql, { skill: "recruiting_coordination", level: 2 }]);
  expect(post("community outreach").must).toEqual([...onlySql, { skill: "community_outreach", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

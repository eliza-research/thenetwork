import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["day pass benefit", "day pass benefit program", "day pass provided benefit", "day pass allowance benefit", "day pass stipend benefit", "day pass coverage benefit", "day pass perk benefit program", "day pass access benefit program", "day pass benefit provided", "employee day pass benefit", "day pass benefit program provided", "day pass benefits", "day pass benefit included", "day pass benefit package", "includes day pass benefit", "free day pass benefit", "day pass benefit-program", "day-pass benefit-program", "day pass benefit plan", "day pass benefit offered", "day pass benefits program", "day pass-benefit", "day-pass benefit", "day-pass-benefit", "day pass-benefit program", "day pass benefits package", "employee day pass benefits", "day pass benefits included", "day-pass benefits", "day pass benefits plan", "day pass benefits offered", "includes day pass benefits", "free day pass benefits", "a day pass benefit", "the day pass benefit", "(day pass benefit)", "day pass benefit?", "day pass benefit:", "day pass benefits program provided", "day\u2013pass benefit", "a day pass benefits", "the day pass benefits", "free day pass benefits program", "includes day pass benefit program", "free day pass benefit program", "day pass benefit available", "day pass benefits available", "employee day pass benefits program", "our day pass benefit", "with day pass benefit", "day pass\u2013benefit", "day pass benefit for employees", "day pass benefit for team members", "day pass benefits for team members", "day pass benefit for the team members", "day pass benefits for the team members", "day pass benefit for all team members", "day pass benefit for colleagues", "day pass benefits for colleagues", "day pass benefit for teammates", "day pass benefits for teammates", "day pass benefits for workers", "day pass benefit for all workers", "day pass benefit for personnel", "day pass benefits for personnel"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["day pass benefits for employees", "day pass benefit for all employees", "day pass benefits for all employees", "day pass benefit for staff", "day pass benefits for staff", "day pass benefit for all staff", "day pass benefits for all staff", "day\u2014pass benefit", "day pass\u2014benefit", "day\u2014pass benefits", "day pass\u2014benefits", "day\u2013pass benefits", "day pass\u2013benefits", "day pass-benefits", "day-pass-benefits", "day pass-benefits program", "day-pass benefits program", "day-pass benefit program", "day-pass benefit plan", "day-pass benefits plan", "day pass benefit programs", "day pass benefits programs", "day pass benefits-program", "day\u2013pass benefit program", "day\u2014pass benefit program", "a day pass benefit program", "the day pass benefit program", "a day pass benefits program", "day\u2013pass\u2013benefit", "day\u2013pass\u2013benefits", "day\u2014pass\u2014benefit", "day pass benefit for team", "day pass benefits for team", "day pass benefit for the team", "day pass benefits for the team", "including day pass benefit", "including day pass benefits", "includes a day pass benefit", "includes the day pass benefit", "including a day pass benefit", "including the day pass benefit", "your day pass benefit", "day pass benefit packages", "day pass benefit plans", "day pass benefits packages", "day pass benefits plans", "day pass benefit for everyone", "day pass benefits for everyone", "day pass benefit for members", "day pass benefit for workers", "day\u2014pass\u2014benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("day pass benefit.").must).toEqual(onlySql);
  expect(post("day  pass benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("recruiting coordination").must).toEqual([...onlySql, { skill: "recruiting_coordination", level: 2 }]);
  expect(post("community outreach").must).toEqual([...onlySql, { skill: "community_outreach", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

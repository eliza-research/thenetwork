import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["festival pass benefit", "festival pass benefit program", "festival pass provided benefit", "festival pass allowance benefit", "festival pass stipend benefit", "festival pass coverage benefit", "festival pass perk benefit program", "festival pass access benefit program", "festival pass benefit provided", "employee festival pass benefit", "festival pass benefit program provided", "festival pass benefits", "festival pass benefit included", "festival pass benefit package", "includes festival pass benefit", "free festival pass benefit", "festival pass benefit-program", "festival-pass benefit-program", "festival pass benefit plan", "festival pass benefit offered", "festival pass benefits program", "festival pass-benefit", "festival-pass benefit", "festival-pass-benefit", "festival pass-benefit program", "festival pass benefits package", "employee festival pass benefits", "festival pass benefits included", "festival-pass benefits", "festival pass benefits plan", "festival pass benefits offered", "includes festival pass benefits", "free festival pass benefits", "a festival pass benefit", "the festival pass benefit", "(festival pass benefit)", "festival pass benefit?", "festival pass benefit:", "festival pass benefits program provided", "festival\u2013pass benefit", "a festival pass benefits", "the festival pass benefits", "free festival pass benefits program", "includes festival pass benefit program", "free festival pass benefit program", "festival pass benefit available", "festival pass benefits available", "employee festival pass benefits program", "our festival pass benefit", "with festival pass benefit", "festival pass\u2013benefit", "festival pass benefit for employees", "festival pass benefits for employees", "festival pass benefit for all employees", "festival pass benefits for all employees", "festival pass benefit for staff", "festival pass benefits for staff", "festival pass benefit for all staff", "festival pass benefits for all staff", "festival\u2014pass benefit", "festival pass\u2014benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["festival\u2014pass benefits", "festival pass\u2014benefits", "festival\u2013pass benefits", "festival pass\u2013benefits", "festival pass-benefits", "festival-pass-benefits", "festival pass-benefits program", "festival-pass benefits program", "festival-pass benefit program", "festival-pass benefit plan", "festival-pass benefits plan", "festival pass benefit programs", "festival pass benefits programs", "festival pass benefits-program", "festival\u2013pass benefit program", "festival\u2014pass benefit program", "a festival pass benefit program", "the festival pass benefit program", "a festival pass benefits program", "festival\u2013pass\u2013benefit", "festival\u2013pass\u2013benefits", "festival\u2014pass\u2014benefit", "festival pass benefit for team", "festival pass benefits for team", "festival pass benefit for the team", "festival pass benefits for the team", "including festival pass benefit", "including festival pass benefits", "includes a festival pass benefit", "includes the festival pass benefit", "including a festival pass benefit", "including the festival pass benefit", "your festival pass benefit", "festival pass benefit packages", "festival pass benefit plans", "festival pass benefits packages", "festival pass benefits plans", "festival pass benefit for everyone", "festival pass benefits for everyone", "festival pass benefit for members", "festival pass benefit for workers", "festival\u2014pass\u2014benefits", "festival pass benefit for team members", "festival pass benefits for team members", "festival pass benefit for colleagues", "festival pass benefits for colleagues", "festival pass benefit for teammates", "festival pass benefits for teammates", "festival pass benefits for workers", "festival pass benefit for all workers", "festival pass benefit for personnel", "festival pass benefits for personnel", "festival pass benefits for all workers", "festival pass benefit for all colleagues", "festival pass benefit for all teammates", "festival pass benefits for all teammates", "festival pass benefit for all personnel", "festival pass benefits for all personnel", "festival pass benefits for all members", "festival pass benefit for all members"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("festival pass benefit.").must).toEqual(onlySql);
  expect(post("festival  pass benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("recruiting coordination").must).toEqual([...onlySql, { skill: "recruiting_coordination", level: 2 }]);
  expect(post("community outreach").must).toEqual([...onlySql, { skill: "community_outreach", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

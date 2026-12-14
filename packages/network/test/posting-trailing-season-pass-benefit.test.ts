import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["season pass benefit", "season pass benefit program", "season pass provided benefit", "season pass allowance benefit", "season pass stipend benefit", "season pass coverage benefit", "season pass perk benefit program", "season pass access benefit program", "season pass benefit provided", "employee season pass benefit", "season pass benefit program provided", "season pass benefits", "season pass benefit included", "season pass benefit package", "includes season pass benefit", "free season pass benefit", "season pass benefit-program", "season-pass benefit-program", "season pass benefit plan", "season pass benefit offered", "season pass benefits program", "season pass-benefit", "season-pass benefit", "season-pass-benefit", "season pass-benefit program", "season pass benefits package", "employee season pass benefits", "season pass benefits included", "season-pass benefits", "season pass benefits plan", "season pass benefits offered", "includes season pass benefits", "free season pass benefits", "a season pass benefit", "the season pass benefit", "(season pass benefit)", "season pass benefit?", "season pass benefit:", "season pass benefits program provided", "season\u2013pass benefit", "a season pass benefits", "the season pass benefits", "free season pass benefits program", "includes season pass benefit program", "season pass benefit for team members", "season pass benefits for team members", "season pass benefit for the team members", "season pass benefit for all team members", "season pass benefit for colleagues", "season pass benefits for colleagues", "season pass benefit for teammates", "season pass benefits for teammates", "season pass benefit for workers", "season pass benefits for workers", "season pass benefit for all workers", "season pass benefit for personnel", "season pass benefits for personnel", "including season pass benefit", "including season pass benefits", "includes a season pass benefit", "includes the season pass benefit", "season pass benefit packages", "season pass benefits packages", "season pass benefit for everyone", "season pass benefit for members"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["free season pass benefit program", "season pass benefit available", "season pass benefits available", "employee season pass benefits program", "our season pass benefit", "with season pass benefit", "season pass\u2013benefit", "season pass benefit for employees", "season pass benefits for employees", "season pass benefit for all employees", "season pass benefits for all employees", "season pass benefit for staff", "season pass benefits for staff", "season pass benefit for all staff", "season pass benefits for all staff", "season\u2014pass benefit", "season pass\u2014benefit", "season\u2014pass benefits", "season pass\u2014benefits", "season\u2013pass benefits", "season pass\u2013benefits", "season pass-benefits", "season-pass-benefits", "season pass-benefits program", "season-pass benefits program", "season-pass benefit program", "season-pass benefit plan", "season-pass benefits plan", "season pass benefit programs", "season pass benefits programs", "season pass benefits-program", "season\u2013pass benefit program", "season\u2014pass benefit program", "a season pass benefit program", "the season pass benefit program", "a season pass benefits program", "season\u2013pass\u2013benefit", "season\u2013pass\u2013benefits", "season\u2014pass\u2014benefit", "season pass benefit for team", "season pass benefits for team", "season pass benefit for the team", "season pass benefits for the team"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("season pass benefit.").must).toEqual(onlySql);
  expect(post("season  pass benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("recruiting coordination").must).toEqual([...onlySql, { skill: "recruiting_coordination", level: 2 }]);
  expect(post("community outreach").must).toEqual([...onlySql, { skill: "community_outreach", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["metro pass benefit", "metro pass benefit program", "metro pass provided benefit", "metro pass allowance benefit", "metro pass stipend benefit", "metro pass coverage benefit", "metro pass perk benefit program", "metro pass access benefit program", "metro pass benefit provided", "employee metro pass benefit", "metro pass benefit program provided", "metro pass benefits", "metro pass benefit included", "metro pass benefit package", "includes metro pass benefit", "free metro pass benefit", "metro pass benefit-program", "metro-pass benefit-program", "metro pass benefit plan", "metro pass benefit offered", "metro pass benefits program", "metro pass-benefit", "metro-pass benefit", "metro-pass-benefit", "metro pass-benefit program", "metro pass benefits package", "employee metro pass benefits", "metro pass benefits included", "metro-pass benefits", "metro pass benefits plan", "metro pass benefits offered", "includes metro pass benefits", "free metro pass benefits", "a metro pass benefit", "the metro pass benefit", "(metro pass benefit)", "metro pass benefit?", "metro pass benefit:", "metro pass benefits program provided", "metro\u2013pass benefit", "a metro pass benefits", "the metro pass benefits", "free metro pass benefits program", "includes metro pass benefit program", "free metro pass benefit program", "metro pass benefit available", "metro pass benefits available", "employee metro pass benefits program", "our metro pass benefit", "with metro pass benefit", "metro pass\u2013benefit", "metro pass benefit for employees", "metro pass benefits for employees", "metro pass benefit for all employees", "metro pass benefits for all employees", "metro pass benefit for staff", "metro pass benefits for staff", "metro pass benefit for all staff", "metro pass benefits for all staff", "metro\u2014pass benefit", "metro pass\u2014benefit", "metro\u2014pass benefits", "metro pass\u2014benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["metro\u2013pass benefits", "metro pass\u2013benefits", "metro pass-benefits", "metro-pass-benefits", "metro pass-benefits program", "metro-pass benefits program", "metro-pass benefit program", "metro-pass benefit plan", "metro-pass benefits plan", "metro pass benefit programs", "metro pass benefits programs", "metro pass benefits-program", "metro\u2013pass benefit program", "metro\u2014pass benefit program", "a metro pass benefit program", "the metro pass benefit program", "a metro pass benefits program", "metro\u2013pass\u2013benefit", "metro\u2013pass\u2013benefits", "metro\u2014pass\u2014benefit", "metro pass benefit for team", "metro pass benefits for team", "metro pass benefit for the team", "metro pass benefits for the team", "including metro pass benefit", "including metro pass benefits", "includes a metro pass benefit", "includes the metro pass benefit", "including a metro pass benefit", "including the metro pass benefit", "your metro pass benefit", "metro pass benefit packages", "metro pass benefit plans", "metro pass benefits packages", "metro pass benefits plans", "metro pass benefit for everyone", "metro pass benefits for everyone", "metro pass benefit for members", "metro pass benefit for workers", "metro\u2014pass\u2014benefits", "metro pass benefit for team members", "metro pass benefits for team members", "metro pass benefit for the team members", "metro pass benefits for the team members", "metro pass benefit for all team members", "metro pass benefit for colleagues", "metro pass benefits for colleagues", "metro pass benefit for teammates", "metro pass benefits for teammates", "metro pass benefits for workers", "metro pass benefit for all workers", "metro pass benefit for personnel", "metro pass benefits for personnel", "metro pass benefits for all workers", "metro pass benefits for all team members", "metro pass benefit for all colleagues", "metro pass benefits for all colleagues", "metro pass benefit for all teammates", "metro pass benefits for all teammates", "metro pass benefit for all personnel", "metro pass benefits for all personnel", "metro pass benefits for all members", "metro pass benefit for all members"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("metro pass benefit.").must).toEqual(onlySql);
  expect(post("metro  pass benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("travel planning").must).toEqual([...onlySql, { skill: "travel_planning", level: 2 }]);
  expect(post("hospitality management").must).toEqual([...onlySql, { skill: "hospitality_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

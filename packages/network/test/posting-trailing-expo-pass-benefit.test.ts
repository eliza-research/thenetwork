import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["expo pass benefit", "expo pass benefit program", "expo pass provided benefit", "expo pass allowance benefit", "expo pass stipend benefit", "expo pass coverage benefit", "expo pass perk benefit program", "expo pass access benefit program", "expo pass benefit provided", "employee expo pass benefit", "expo pass benefit program provided", "expo pass benefits", "expo pass benefit included", "expo pass benefit package", "includes expo pass benefit", "free expo pass benefit", "expo pass benefit-program", "expo-pass benefit-program", "expo pass benefit plan", "expo pass benefit offered", "expo pass benefits program", "expo pass-benefit", "expo-pass benefit", "expo-pass-benefit", "expo pass-benefit program", "expo pass benefits package", "employee expo pass benefits", "expo pass benefits included", "expo-pass benefits", "expo pass benefits plan", "expo pass benefits offered", "includes expo pass benefits", "free expo pass benefits", "a expo pass benefit", "the expo pass benefit", "(expo pass benefit)", "expo pass benefit?", "expo pass benefit:", "expo pass benefits program provided", "expo\u2013pass benefit", "a expo pass benefits", "the expo pass benefits", "free expo pass benefits program", "includes expo pass benefit program", "free expo pass benefit program", "expo pass benefit available", "expo pass benefits available", "employee expo pass benefits program", "our expo pass benefit", "with expo pass benefit", "expo pass\u2013benefit", "expo pass benefit for employees", "expo pass benefits for employees", "expo pass benefit for all employees", "expo pass benefits for all employees", "expo pass benefit for staff", "expo pass benefits for staff", "expo pass benefit for all staff", "expo pass benefits for all staff", "expo\u2014pass benefit", "expo pass\u2014benefit", "expo\u2014pass benefits", "expo pass\u2014benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["expo\u2013pass benefits", "expo pass\u2013benefits", "expo pass-benefits", "expo-pass-benefits", "expo pass-benefits program", "expo-pass benefits program", "expo-pass benefit program", "expo-pass benefit plan", "expo-pass benefits plan", "expo pass benefit programs", "expo pass benefits programs", "expo pass benefits-program", "expo\u2013pass benefit program", "expo\u2014pass benefit program", "a expo pass benefit program", "the expo pass benefit program", "a expo pass benefits program", "expo\u2013pass\u2013benefit", "expo\u2013pass\u2013benefits", "expo\u2014pass\u2014benefit", "expo pass benefit for team", "expo pass benefits for team", "expo pass benefit for the team", "expo pass benefits for the team", "including expo pass benefit", "including expo pass benefits", "includes a expo pass benefit", "includes the expo pass benefit", "including a expo pass benefit", "including the expo pass benefit", "your expo pass benefit", "expo pass benefit packages", "expo pass benefit plans", "expo pass benefits packages", "expo pass benefits plans", "expo pass benefit for everyone", "expo pass benefits for everyone", "expo pass benefit for members", "expo pass benefit for workers", "expo\u2014pass\u2014benefits", "expo pass benefit for team members", "expo pass benefits for team members", "expo pass benefit for the team members", "expo pass benefits for the team members", "expo pass benefit for all team members", "expo pass benefit for colleagues", "expo pass benefits for colleagues", "expo pass benefit for teammates", "expo pass benefits for teammates", "expo pass benefits for workers", "expo pass benefit for all workers", "expo pass benefit for personnel", "expo pass benefits for personnel", "expo pass benefits for all workers", "expo pass benefits for all team members", "expo pass benefit for all colleagues", "expo pass benefits for all colleagues", "expo pass benefit for all teammates", "expo pass benefits for all teammates", "expo pass benefit for all personnel", "expo pass benefits for all personnel", "expo pass benefits for all members", "expo pass benefit for all members"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("expo pass benefit.").must).toEqual(onlySql);
  expect(post("expo  pass benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("recruiting coordination").must).toEqual([...onlySql, { skill: "recruiting_coordination", level: 2 }]);
  expect(post("community outreach").must).toEqual([...onlySql, { skill: "community_outreach", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

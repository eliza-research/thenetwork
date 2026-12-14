import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["bike pass benefit", "bike pass benefit program", "bike pass provided benefit", "bike pass allowance benefit", "bike pass stipend benefit", "bike pass coverage benefit", "bike pass perk benefit program", "bike pass access benefit program", "bike pass benefit provided", "employee bike pass benefit", "bike pass benefit program provided", "bike pass benefits", "bike pass benefit included", "bike pass benefit package", "includes bike pass benefit", "free bike pass benefit", "bike pass benefit-program", "bike-pass benefit-program", "bike pass benefit plan", "bike pass benefit offered", "bike pass benefits program", "bike pass-benefit", "bike-pass benefit", "bike-pass-benefit", "bike pass-benefit program", "bike pass benefits package", "employee bike pass benefits", "bike pass benefits included", "bike-pass benefits", "bike pass benefits plan", "bike pass benefits offered", "includes bike pass benefits", "free bike pass benefits", "a bike pass benefit", "the bike pass benefit", "(bike pass benefit)", "bike pass benefit?", "bike pass benefit:", "bike pass benefits program provided", "bike\u2013pass benefit", "a bike pass benefits", "the bike pass benefits", "free bike pass benefits program", "includes bike pass benefit program", "free bike pass benefit program", "bike pass benefit available", "bike pass benefits available", "employee bike pass benefits program", "our bike pass benefit", "with bike pass benefit", "bike pass\u2013benefit", "bike pass benefit for employees", "bike pass benefits for employees", "bike pass benefit for all employees", "bike pass benefits for all employees", "bike pass benefit for staff", "bike pass benefits for staff", "bike pass benefit for all staff", "bike pass benefits for all staff", "bike\u2014pass benefit", "bike pass\u2014benefit", "bike\u2014pass benefits", "bike pass\u2014benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["bike\u2013pass benefits", "bike pass\u2013benefits", "bike pass-benefits", "bike-pass-benefits", "bike pass-benefits program", "bike-pass benefits program", "bike-pass benefit program", "bike-pass benefit plan", "bike-pass benefits plan", "bike pass benefit programs", "bike pass benefits programs", "bike pass benefits-program", "bike\u2013pass benefit program", "bike\u2014pass benefit program", "a bike pass benefit program", "the bike pass benefit program", "a bike pass benefits program", "bike\u2013pass\u2013benefit", "bike\u2013pass\u2013benefits", "bike\u2014pass\u2014benefit", "bike pass benefit for team", "bike pass benefits for team", "bike pass benefit for the team", "bike pass benefits for the team", "including bike pass benefit", "including bike pass benefits", "includes a bike pass benefit", "includes the bike pass benefit", "including a bike pass benefit", "including the bike pass benefit", "your bike pass benefit", "bike pass benefit packages", "bike pass benefit plans", "bike pass benefits packages", "bike pass benefits plans", "bike pass benefit for everyone", "bike pass benefits for everyone", "bike pass benefit for members", "bike pass benefit for workers", "bike\u2014pass\u2014benefits", "bike pass benefit for team members", "bike pass benefits for team members", "bike pass benefit for the team members", "bike pass benefits for the team members", "bike pass benefit for all team members", "bike pass benefit for colleagues", "bike pass benefits for colleagues", "bike pass benefit for teammates", "bike pass benefits for teammates", "bike pass benefits for workers", "bike pass benefit for all workers", "bike pass benefit for personnel", "bike pass benefits for personnel", "bike pass benefits for all workers", "bike pass benefits for all team members", "bike pass benefit for all colleagues", "bike pass benefits for all colleagues", "bike pass benefit for all teammates", "bike pass benefits for all teammates", "bike pass benefit for all personnel", "bike pass benefits for all personnel", "bike pass benefits for all members", "bike pass benefit for all members"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("bike pass benefit.").must).toEqual(onlySql);
  expect(post("bike  pass benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("fitness coaching").must).toEqual([...onlySql, { skill: "fitness_coaching", level: 2 }]);
  expect(post("wellness coaching").must).toEqual([...onlySql, { skill: "wellness_coaching", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

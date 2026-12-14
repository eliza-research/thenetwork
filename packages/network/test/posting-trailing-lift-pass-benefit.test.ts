import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["lift pass benefit", "lift pass benefit program", "lift pass provided benefit", "lift pass allowance benefit", "lift pass stipend benefit", "lift pass coverage benefit", "lift pass perk benefit program", "lift pass access benefit program", "lift pass benefit provided", "employee lift pass benefit", "lift pass benefit program provided", "lift pass benefits", "lift pass benefit included", "lift pass benefit package", "includes lift pass benefit", "free lift pass benefit", "lift pass benefit-program", "lift-pass benefit-program", "lift pass benefit plan", "lift pass benefit offered", "lift pass benefits program", "lift pass-benefit", "lift-pass benefit", "lift-pass-benefit", "lift pass-benefit program", "lift pass benefits package", "employee lift pass benefits", "lift pass benefits included", "lift-pass benefits", "lift pass benefits plan", "lift pass benefits offered", "includes lift pass benefits", "free lift pass benefits", "a lift pass benefit", "the lift pass benefit", "(lift pass benefit)", "lift pass benefit?", "lift pass benefit:", "lift pass benefits program provided", "lift\u2013pass benefit", "a lift pass benefits", "the lift pass benefits", "free lift pass benefits program", "includes lift pass benefit program", "free lift pass benefit program", "lift pass benefit available", "lift pass benefits available", "employee lift pass benefits program", "our lift pass benefit", "with lift pass benefit", "lift pass\u2013benefit", "lift pass benefit for employees", "lift pass benefits for employees", "lift pass benefit for all employees", "lift pass benefits for all employees", "lift pass benefit for staff", "lift pass benefits for staff", "lift pass benefit for all staff", "lift pass benefits for all staff", "lift\u2014pass benefit", "lift pass\u2014benefit", "lift\u2014pass benefits", "lift pass\u2014benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["lift\u2013pass benefits", "lift pass\u2013benefits", "lift pass-benefits", "lift-pass-benefits", "lift pass-benefits program", "lift-pass benefits program", "lift-pass benefit program", "lift-pass benefit plan", "lift-pass benefits plan", "lift pass benefit programs", "lift pass benefits programs", "lift pass benefits-program", "lift\u2013pass benefit program", "lift\u2014pass benefit program", "a lift pass benefit program", "the lift pass benefit program", "a lift pass benefits program", "lift\u2013pass\u2013benefit", "lift\u2013pass\u2013benefits", "lift\u2014pass\u2014benefit", "lift pass benefit for team", "lift pass benefits for team", "lift pass benefit for the team", "lift pass benefits for the team", "including lift pass benefit", "including lift pass benefits", "includes a lift pass benefit", "includes the lift pass benefit", "including a lift pass benefit", "including the lift pass benefit", "your lift pass benefit", "lift pass benefit packages", "lift pass benefit plans", "lift pass benefits packages", "lift pass benefits plans", "lift pass benefit for everyone", "lift pass benefits for everyone", "lift pass benefit for members", "lift pass benefit for workers", "lift\u2014pass\u2014benefits", "lift pass benefit for team members", "lift pass benefits for team members", "lift pass benefit for the team members", "lift pass benefits for the team members", "lift pass benefit for all team members", "lift pass benefit for colleagues", "lift pass benefits for colleagues", "lift pass benefit for teammates", "lift pass benefits for teammates", "lift pass benefits for workers", "lift pass benefit for all workers", "lift pass benefit for personnel", "lift pass benefits for personnel", "lift pass benefits for all workers", "lift pass benefits for all team members", "lift pass benefit for all colleagues", "lift pass benefits for all colleagues", "lift pass benefit for all teammates", "lift pass benefits for all teammates", "lift pass benefit for all personnel", "lift pass benefits for all personnel", "lift pass benefits for all members", "lift pass benefit for all members"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("lift pass benefit.").must).toEqual(onlySql);
  expect(post("lift  pass benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("fitness coaching").must).toEqual([...onlySql, { skill: "fitness_coaching", level: 2 }]);
  expect(post("wellness coaching").must).toEqual([...onlySql, { skill: "wellness_coaching", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

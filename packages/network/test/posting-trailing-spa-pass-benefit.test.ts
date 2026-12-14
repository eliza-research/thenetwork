import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["spa pass benefit", "spa pass benefit program", "spa pass provided benefit", "spa pass allowance benefit", "spa pass stipend benefit", "spa pass coverage benefit", "spa pass perk benefit program", "spa pass access benefit program", "spa pass benefit provided", "employee spa pass benefit", "spa pass benefit program provided", "spa pass benefits", "spa pass benefit included", "spa pass benefit package", "includes spa pass benefit", "free spa pass benefit", "spa pass benefit-program", "spa-pass benefit-program", "spa pass benefit plan", "spa pass benefit offered", "spa pass benefits program", "spa pass-benefit", "spa-pass benefit", "spa-pass-benefit", "spa pass-benefit program", "spa pass benefits package", "employee spa pass benefits", "spa pass benefits included", "spa-pass benefits", "spa pass benefits plan", "spa pass benefits offered", "includes spa pass benefits", "free spa pass benefits", "a spa pass benefit", "the spa pass benefit", "(spa pass benefit)", "spa pass benefit?", "spa pass benefit:", "spa pass benefits program provided", "spa\u2013pass benefit", "a spa pass benefits", "the spa pass benefits", "free spa pass benefits program", "includes spa pass benefit program", "free spa pass benefit program", "spa pass benefit available", "spa pass benefits available", "employee spa pass benefits program", "our spa pass benefit", "with spa pass benefit", "spa pass\u2013benefit", "spa pass benefit for employees", "spa pass benefit for team members", "spa pass benefits for team members", "spa pass benefit for the team members", "spa pass benefits for the team members", "spa pass benefit for all team members", "spa pass benefit for colleagues", "spa pass benefits for colleagues", "spa pass benefit for teammates", "spa pass benefits for teammates", "spa pass benefits for workers", "spa pass benefit for all workers", "spa pass benefit for personnel", "spa pass benefits for personnel"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["spa pass benefits for employees", "spa pass benefit for all employees", "spa pass benefits for all employees", "spa pass benefit for staff", "spa pass benefits for staff", "spa pass benefit for all staff", "spa pass benefits for all staff", "spa\u2014pass benefit", "spa pass\u2014benefit", "spa\u2014pass benefits", "spa pass\u2014benefits", "spa\u2013pass benefits", "spa pass\u2013benefits", "spa pass-benefits", "spa-pass-benefits", "spa pass-benefits program", "spa-pass benefits program", "spa-pass benefit program", "spa-pass benefit plan", "spa-pass benefits plan", "spa pass benefit programs", "spa pass benefits programs", "spa pass benefits-program", "spa\u2013pass benefit program", "spa\u2014pass benefit program", "a spa pass benefit program", "the spa pass benefit program", "a spa pass benefits program", "spa\u2013pass\u2013benefit", "spa\u2013pass\u2013benefits", "spa\u2014pass\u2014benefit", "spa pass benefit for team", "spa pass benefits for team", "spa pass benefit for the team", "spa pass benefits for the team", "including spa pass benefit", "including spa pass benefits", "includes a spa pass benefit", "includes the spa pass benefit", "including a spa pass benefit", "including the spa pass benefit", "your spa pass benefit", "spa pass benefit packages", "spa pass benefit plans", "spa pass benefits packages", "spa pass benefits plans", "spa pass benefit for everyone", "spa pass benefits for everyone", "spa pass benefit for members", "spa pass benefit for workers", "spa\u2014pass\u2014benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("spa pass benefit.").must).toEqual(onlySql);
  expect(post("spa  pass benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("fitness coaching").must).toEqual([...onlySql, { skill: "fitness_coaching", level: 2 }]);
  expect(post("wellness coaching").must).toEqual([...onlySql, { skill: "wellness_coaching", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

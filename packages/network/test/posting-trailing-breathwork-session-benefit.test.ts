import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["breathwork session benefit", "breathwork session benefit program", "breathwork session provided benefit", "breathwork session allowance benefit", "breathwork session stipend benefit", "breathwork session coverage benefit", "breathwork session perk benefit program", "breathwork session benefit provided", "employee breathwork session benefit", "breathwork session benefits", "breathwork session benefit included", "breathwork session benefit package", "includes breathwork session benefit", "free breathwork session benefit", "breathwork session benefit-program", "breathwork-session benefit-program", "breathwork session benefit plan", "breathwork session benefit offered", "breathwork session benefits program", "breathwork session-benefit", "breathwork-session benefit", "breathwork-session-benefit", "breathwork session-benefit program", "breathwork session benefits package", "employee breathwork session benefits", "breathwork session benefits included", "breathwork-session benefits", "breathwork session benefits plan", "breathwork session benefits offered", "includes breathwork session benefits", "free breathwork session benefits", "a breathwork session benefit", "the breathwork session benefit", "(breathwork session benefit)", "breathwork session benefit?", "breathwork session benefit:", "breathwork\u2013session benefit", "a breathwork session benefits", "the breathwork session benefits", "free breathwork session benefits program", "including breathwork session benefit", "including breathwork session benefits", "includes a breathwork session benefit", "includes the breathwork session benefit", "including a breathwork session benefit", "including the breathwork session benefit", "your breathwork session benefit", "breathwork session benefit packages", "breathwork session benefit plans", "breathwork session benefits packages", "breathwork session benefits plans", "breathwork session benefit for everyone", "breathwork session benefits for everyone", "breathwork session benefit for members", "breathwork session benefit for workers", "breathwork\u2014session\u2014benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["free breathwork session benefit program", "breathwork session benefit available", "breathwork session benefits available", "our breathwork session benefit", "with breathwork session benefit", "breathwork session\u2013benefit", "breathwork session benefit for employees", "breathwork session benefit for staff", "breathwork session benefits for staff", "breathwork session benefit for all staff", "breathwork\u2014session benefit", "breathwork session\u2014benefit", "breathwork\u2014session benefits", "breathwork session\u2014benefits", "breathwork\u2013session benefits", "breathwork session\u2013benefits", "breathwork session-benefits", "breathwork-session-benefits", "breathwork session-benefits program", "breathwork-session benefits program", "breathwork session benefit for all employees", "breathwork session benefits for all employees", "breathwork-session benefit program", "breathwork-session benefit plan", "breathwork-session benefits plan", "breathwork session benefit programs", "breathwork session benefits programs", "breathwork session benefits-program", "breathwork\u2013session benefit program", "breathwork\u2014session benefit program", "a breathwork session benefit program", "the breathwork session benefit program", "a breathwork session benefits program", "breathwork\u2013session\u2013benefit", "breathwork\u2013session\u2013benefits", "breathwork\u2014session\u2014benefit", "breathwork session benefit for team", "breathwork session benefits for team", "breathwork session benefit for the team", "breathwork session benefits for the team"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("breathwork session benefit.").must).toEqual(onlySql);
  expect(post("breathwork  session benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("fitness coaching").must).toEqual([...onlySql, { skill: "fitness_coaching", level: 2 }]);
  expect(post("wellness coaching").must).toEqual([...onlySql, { skill: "wellness_coaching", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

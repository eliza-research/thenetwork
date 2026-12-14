import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["stretch session benefit", "stretch session benefit program", "stretch session provided benefit", "stretch session allowance benefit", "stretch session stipend benefit", "stretch session coverage benefit", "stretch session perk benefit program", "stretch session access benefit program", "stretch session benefit provided", "employee stretch session benefit", "stretch session benefit program provided", "stretch session benefits", "stretch session benefit included", "stretch session benefit package", "includes stretch session benefit", "free stretch session benefit", "stretch session benefit-program", "stretch-session benefit-program", "stretch session benefit plan", "stretch session benefit offered", "stretch session benefits program", "stretch session-benefit", "stretch-session benefit", "stretch-session-benefit", "stretch session-benefit program", "stretch session benefits package", "employee stretch session benefits", "stretch session benefits included", "stretch-session benefits", "stretch session benefits plan", "stretch session benefits offered", "includes stretch session benefits", "free stretch session benefits", "a stretch session benefit", "the stretch session benefit", "(stretch session benefit)", "stretch session benefit?", "stretch session benefit:", "stretch\u2013session benefit", "a stretch session benefits", "the stretch session benefits", "free stretch session benefits program", "includes stretch session benefit program", "including stretch session benefit", "including stretch session benefits", "includes a stretch session benefit", "includes the stretch session benefit", "including a stretch session benefit", "including the stretch session benefit", "your stretch session benefit", "stretch session benefit packages", "stretch session benefit plans", "stretch session benefits packages", "stretch session benefits plans", "stretch session benefit for everyone", "stretch session benefits for everyone", "stretch session benefit for members", "stretch session benefit for workers", "stretch\u2014session\u2014benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["free stretch session benefit program", "stretch session benefit available", "stretch session benefits available", "our stretch session benefit", "with stretch session benefit", "stretch session\u2013benefit", "stretch session benefit for employees", "stretch session benefits for employees", "stretch session benefit for staff", "stretch session benefits for staff", "stretch session benefit for all staff", "stretch session benefits for all staff", "stretch\u2014session benefit", "stretch session\u2014benefit", "stretch\u2014session benefits", "stretch session\u2014benefits", "stretch\u2013session benefits", "stretch session\u2013benefits", "stretch session-benefits", "stretch-session-benefits", "stretch session-benefits program", "stretch-session benefits program", "stretch session benefit for all employees", "stretch session benefits for all employees", "stretch-session benefit program", "stretch-session benefit plan", "stretch-session benefits plan", "stretch session benefit programs", "stretch session benefits programs", "stretch session benefits-program", "stretch\u2013session benefit program", "stretch\u2014session benefit program", "a stretch session benefit program", "the stretch session benefit program", "a stretch session benefits program", "stretch\u2013session\u2013benefit", "stretch\u2013session\u2013benefits", "stretch\u2014session\u2014benefit", "stretch session benefit for team", "stretch session benefits for team", "stretch session benefit for the team", "stretch session benefits for the team"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("stretch session benefit.").must).toEqual(onlySql);
  expect(post("stretch  session benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("fitness coaching").must).toEqual([...onlySql, { skill: "fitness_coaching", level: 2 }]);
  expect(post("wellness coaching").must).toEqual([...onlySql, { skill: "wellness_coaching", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

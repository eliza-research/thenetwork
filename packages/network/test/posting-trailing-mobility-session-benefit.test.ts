import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["mobility session benefit", "mobility session benefit program", "mobility session provided benefit", "mobility session allowance benefit", "mobility session stipend benefit", "mobility session coverage benefit", "mobility session perk benefit program", "mobility session access benefit program", "mobility session benefit provided", "employee mobility session benefit", "mobility session benefits", "mobility session benefit included", "mobility session benefit package", "includes mobility session benefit", "free mobility session benefit", "mobility session benefit-program", "mobility-session benefit-program", "mobility session benefit plan", "mobility session benefit offered", "mobility session benefits program", "mobility session-benefit", "mobility-session benefit", "mobility-session-benefit", "mobility session-benefit program", "mobility session benefits package", "employee mobility session benefits", "mobility session benefits included", "mobility-session benefits", "mobility session benefits plan", "mobility session benefits offered", "includes mobility session benefits", "free mobility session benefits", "a mobility session benefit", "the mobility session benefit", "(mobility session benefit)", "mobility session benefit?", "mobility session benefit:", "mobility\u2013session benefit", "a mobility session benefits", "the mobility session benefits", "free mobility session benefits program", "free mobility session benefit program", "including mobility session benefit", "including mobility session benefits", "includes a mobility session benefit", "includes the mobility session benefit", "including a mobility session benefit", "including the mobility session benefit", "your mobility session benefit", "mobility session benefit packages", "mobility session benefit plans", "mobility session benefits packages", "mobility session benefits plans", "mobility session benefit for everyone", "mobility session benefits for everyone", "mobility session benefit for members", "mobility session benefit for workers", "mobility\u2014session\u2014benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["mobility session benefit available", "mobility session benefits available", "our mobility session benefit", "with mobility session benefit", "mobility session\u2013benefit", "mobility session benefit for employees", "mobility session benefits for employees", "mobility session benefit for staff", "mobility session benefits for staff", "mobility session benefit for all staff", "mobility session benefits for all staff", "mobility\u2014session benefit", "mobility session\u2014benefit", "mobility\u2014session benefits", "mobility session\u2014benefits", "mobility\u2013session benefits", "mobility session\u2013benefits", "mobility session-benefits", "mobility-session-benefits", "mobility session-benefits program", "mobility-session benefits program", "mobility session benefit for all employees", "mobility session benefits for all employees", "mobility-session benefit program", "mobility-session benefit plan", "mobility-session benefits plan", "mobility session benefit programs", "mobility session benefits programs", "mobility session benefits-program", "mobility\u2013session benefit program", "mobility\u2014session benefit program", "a mobility session benefit program", "the mobility session benefit program", "a mobility session benefits program", "mobility\u2013session\u2013benefit", "mobility\u2013session\u2013benefits", "mobility\u2014session\u2014benefit", "mobility session benefit for team", "mobility session benefits for team", "mobility session benefit for the team", "mobility session benefits for the team"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("mobility session benefit.").must).toEqual(onlySql);
  expect(post("mobility  session benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("fitness coaching").must).toEqual([...onlySql, { skill: "fitness_coaching", level: 2 }]);
  expect(post("wellness coaching").must).toEqual([...onlySql, { skill: "wellness_coaching", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

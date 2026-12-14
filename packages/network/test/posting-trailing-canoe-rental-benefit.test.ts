import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["canoe rental benefit", "canoe rental benefit program", "canoe rental provided benefit", "canoe rental allowance benefit", "canoe rental stipend benefit", "canoe rental coverage benefit", "canoe rental perk benefit program", "canoe rental access benefit program", "canoe rental benefit provided", "employee canoe rental benefit", "canoe rental benefit program provided", "canoe rental benefits", "canoe rental benefit included", "canoe rental benefit package", "includes canoe rental benefit", "free canoe rental benefit", "canoe rental benefit-program", "canoe-rental benefit-program", "canoe rental benefit plan", "canoe rental benefit offered", "canoe rental benefits program", "canoe rental-benefit", "canoe-rental benefit", "canoe-rental-benefit", "canoe rental-benefit program", "canoe rental benefits package", "employee canoe rental benefits", "canoe rental benefits included", "canoe-rental benefits", "canoe rental benefits plan", "canoe rental benefits offered", "includes canoe rental benefits", "free canoe rental benefits", "a canoe rental benefit", "the canoe rental benefit", "(canoe rental benefit)", "canoe rental benefit?", "canoe rental benefit:", "canoe rental benefits program provided", "canoe\u2013rental benefit", "a canoe rental benefits", "the canoe rental benefits", "free canoe rental benefits program", "includes canoe rental benefit program", "free canoe rental benefit program", "canoe rental benefit available", "canoe rental benefits available", "employee canoe rental benefits program", "our canoe rental benefit", "with canoe rental benefit", "canoe rental\u2013benefit", "canoe rental benefit for employees", "canoe rental benefits for employees", "canoe rental benefit for all employees", "canoe rental benefits for all employees", "canoe rental benefit for staff", "canoe rental benefits for staff"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["canoe rental benefit for all staff", "canoe rental benefits for all staff", "canoe\u2014rental benefit", "canoe rental\u2014benefit", "canoe\u2014rental benefits", "canoe rental\u2014benefits", "canoe\u2013rental benefits", "canoe rental\u2013benefits", "canoe rental-benefits", "canoe-rental-benefits", "canoe rental-benefits program", "canoe-rental benefits program", "canoe-rental benefit program", "canoe-rental benefit plan", "canoe-rental benefits plan", "canoe rental benefit programs", "canoe rental benefits programs", "canoe rental benefits-program", "canoe\u2013rental benefit program", "canoe\u2014rental benefit program", "a canoe rental benefit program", "the canoe rental benefit program", "a canoe rental benefits program", "canoe\u2013rental\u2013benefit", "canoe\u2013rental\u2013benefits", "canoe\u2014rental\u2014benefit", "canoe rental benefit for team", "canoe rental benefits for team", "canoe rental benefit for the team", "canoe rental benefits for the team", "including canoe rental benefit", "including canoe rental benefits", "includes a canoe rental benefit", "includes the canoe rental benefit", "including a canoe rental benefit", "including the canoe rental benefit", "your canoe rental benefit", "canoe rental benefit packages", "canoe rental benefit plans", "canoe rental benefits packages", "canoe rental benefits plans", "canoe rental benefit for everyone", "canoe rental benefits for everyone", "canoe rental benefit for members", "canoe rental benefit for workers", "canoe\u2014rental\u2014benefits", "canoe rental benefit for team members", "canoe rental benefits for team members", "canoe rental benefit for colleagues", "canoe rental benefits for colleagues", "canoe rental benefit for teammates", "canoe rental benefits for teammates", "canoe rental benefits for workers", "canoe rental benefit for all workers", "canoe rental benefit for personnel", "canoe rental benefits for personnel"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("canoe rental benefit.").must).toEqual(onlySql);
  expect(post("canoe  rental benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("fitness coaching").must).toEqual([...onlySql, { skill: "fitness_coaching", level: 2 }]);
  expect(post("wellness coaching").must).toEqual([...onlySql, { skill: "wellness_coaching", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

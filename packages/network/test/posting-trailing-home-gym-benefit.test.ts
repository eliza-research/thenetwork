import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["home gym benefit", "home gym benefit program", "home gym provided benefit", "home gym allowance benefit", "home gym stipend benefit", "home gym coverage benefit", "home gym perk benefit program", "home gym access benefit program", "home gym benefit provided", "employee home gym benefit", "home gym benefit program provided", "home gym benefits", "home gym benefit included", "home gym benefit package", "includes home gym benefit", "free home gym benefit", "home gym benefit-program", "home-gym benefit-program", "home gym benefit plan", "home gym benefit offered", "home gym benefits program", "home gym-benefit", "home-gym benefit", "home-gym-benefit", "home gym-benefit program", "home gym benefits package", "employee home gym benefits", "home gym benefits included", "home-gym benefits", "home gym benefits plan", "home gym benefits offered", "includes home gym benefits", "free home gym benefits", "a home gym benefit", "the home gym benefit", "(home gym benefit)", "home gym benefit?", "home gym benefit:", "home gym benefits program provided", "home\u2013gym benefit", "a home gym benefits", "the home gym benefits", "free home gym benefits program", "includes home gym benefit program", "free home gym benefit program", "home gym benefit available", "home gym benefits available", "employee home gym benefits program", "our home gym benefit", "with home gym benefit", "home gym\u2013benefit", "home gym benefit for employees", "home gym benefits for employees", "home gym benefit for all employees", "home gym benefits for all employees", "home gym benefit for staff", "home gym benefits for staff", "home gym benefit for all staff"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["home gym benefits for all staff", "home\u2014gym benefit", "home gym\u2014benefit", "home\u2014gym benefits", "home gym\u2014benefits", "home\u2013gym benefits", "home gym\u2013benefits", "home gym-benefits", "home-gym-benefits", "home gym-benefits program", "home-gym benefits program", "home-gym benefit program", "home-gym benefit plan", "home-gym benefits plan", "home gym benefit programs", "home gym benefits programs", "home gym benefits-program", "home\u2013gym benefit program", "home\u2014gym benefit program", "a home gym benefit program", "the home gym benefit program", "a home gym benefits program", "home\u2013gym\u2013benefit", "home\u2013gym\u2013benefits", "home\u2014gym\u2014benefit", "home gym benefit for team", "home gym benefits for team", "home gym benefit for the team", "home gym benefits for the team", "including home gym benefit", "including home gym benefits", "includes a home gym benefit", "includes the home gym benefit", "including a home gym benefit", "including the home gym benefit", "your home gym benefit", "home gym benefit packages", "home gym benefit plans", "home gym benefits packages", "home gym benefits plans", "home gym benefit for everyone", "home gym benefits for everyone", "home gym benefit for members", "home gym benefit for workers", "home\u2014gym\u2014benefits", "home gym benefit for team members", "home gym benefits for team members", "home gym benefit for the team members", "home gym benefits for the team members", "home gym benefit for all team members", "home gym benefit for colleagues", "home gym benefits for colleagues", "home gym benefit for teammates", "home gym benefits for teammates", "home gym benefits for workers", "home gym benefit for all workers", "home gym benefit for personnel", "home gym benefits for personnel"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("home gym benefit.").must).toEqual(onlySql);
  expect(post("home  gym benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("fitness coaching").must).toEqual([...onlySql, { skill: "fitness_coaching", level: 2 }]);
  expect(post("wellness coaching").must).toEqual([...onlySql, { skill: "wellness_coaching", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

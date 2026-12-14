import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["boxing gym benefit", "boxing gym benefit program", "boxing gym provided benefit", "boxing gym allowance benefit", "boxing gym stipend benefit", "boxing gym coverage benefit", "boxing gym perk benefit program", "boxing gym access benefit program", "boxing gym benefit provided", "employee boxing gym benefit", "boxing gym benefit program provided", "boxing gym benefits", "boxing gym benefit included", "boxing gym benefit package", "includes boxing gym benefit", "free boxing gym benefit", "boxing gym benefit-program", "boxing-gym benefit-program", "boxing gym benefit plan", "boxing gym benefit offered", "boxing gym benefits program", "boxing gym-benefit", "boxing-gym benefit", "boxing-gym-benefit", "boxing gym-benefit program", "boxing gym benefits package", "employee boxing gym benefits", "boxing gym benefits included", "boxing-gym benefits", "boxing gym benefits plan", "boxing gym benefits offered", "includes boxing gym benefits", "free boxing gym benefits", "a boxing gym benefit", "the boxing gym benefit", "(boxing gym benefit)", "boxing gym benefit?", "boxing gym benefit:", "boxing gym benefits program provided", "boxing\u2013gym benefit", "a boxing gym benefits", "the boxing gym benefits", "free boxing gym benefits program", "includes boxing gym benefit program", "including boxing gym benefit", "including boxing gym benefits", "includes a boxing gym benefit", "includes the boxing gym benefit", "including a boxing gym benefit", "including the boxing gym benefit", "your boxing gym benefit", "boxing gym benefit packages", "boxing gym benefit plans", "boxing gym benefits packages", "boxing gym benefits plans", "boxing gym benefit for everyone", "boxing gym benefits for everyone", "boxing gym benefit for members", "boxing gym benefit for workers", "boxing\u2014gym\u2014benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["free boxing gym benefit program", "boxing gym benefit available", "boxing gym benefits available", "employee boxing gym benefits program", "our boxing gym benefit", "with boxing gym benefit", "boxing gym\u2013benefit", "boxing gym benefit for employees", "boxing gym benefits for employees", "boxing gym benefit for all employees", "boxing gym benefits for all employees", "boxing gym benefit for staff", "boxing gym benefits for staff", "boxing gym benefit for all staff", "boxing gym benefits for all staff", "boxing\u2014gym benefit", "boxing gym\u2014benefit", "boxing\u2014gym benefits", "boxing gym\u2014benefits", "boxing\u2013gym benefits", "boxing gym\u2013benefits", "boxing gym-benefits", "boxing-gym-benefits", "boxing gym-benefits program", "boxing-gym benefits program", "boxing-gym benefit program", "boxing-gym benefit plan", "boxing-gym benefits plan", "boxing gym benefit programs", "boxing gym benefits programs", "boxing gym benefits-program", "boxing\u2013gym benefit program", "boxing\u2014gym benefit program", "a boxing gym benefit program", "the boxing gym benefit program", "a boxing gym benefits program", "boxing\u2013gym\u2013benefit", "boxing\u2013gym\u2013benefits", "boxing\u2014gym\u2014benefit", "boxing gym benefit for team", "boxing gym benefits for team", "boxing gym benefit for the team", "boxing gym benefits for the team"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("boxing gym benefit.").must).toEqual(onlySql);
  expect(post("boxing  gym benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("fitness coaching").must).toEqual([...onlySql, { skill: "fitness_coaching", level: 2 }]);
  expect(post("wellness coaching").must).toEqual([...onlySql, { skill: "wellness_coaching", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

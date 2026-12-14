import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["gym pass benefit", "gym pass benefit program", "gym pass provided benefit", "gym pass allowance benefit", "gym pass stipend benefit", "gym pass coverage benefit", "gym pass perk benefit program", "gym pass access benefit program", "gym pass benefit provided", "employee gym pass benefit", "gym pass benefit program provided", "gym pass benefits", "gym pass benefit included", "gym pass benefit package", "includes gym pass benefit", "free gym pass benefit", "gym pass benefit-program", "gym-pass benefit-program", "gym pass benefit plan", "gym pass benefit offered", "gym pass benefits program", "gym pass-benefit", "gym-pass benefit", "gym-pass-benefit", "gym pass-benefit program", "gym pass benefits package", "employee gym pass benefits", "gym pass benefits included", "gym-pass benefits", "gym pass benefits plan", "gym pass benefits offered", "includes gym pass benefits", "free gym pass benefits", "a gym pass benefit", "the gym pass benefit", "(gym pass benefit)", "gym pass benefit?", "gym pass benefit:", "gym pass benefits program provided", "gym\u2013pass benefit", "a gym pass benefits", "the gym pass benefits", "free gym pass benefits program", "includes gym pass benefit program", "free gym pass benefit program", "gym pass benefit available", "gym pass benefits available", "employee gym pass benefits program", "our gym pass benefit", "with gym pass benefit", "gym pass\u2013benefit", "gym pass benefit for employees", "gym pass benefit for team members", "gym pass benefits for team members", "gym pass benefit for the team members", "gym pass benefits for the team members", "gym pass benefit for all team members", "gym pass benefit for colleagues", "gym pass benefits for colleagues", "gym pass benefit for teammates", "gym pass benefits for teammates", "gym pass benefits for workers", "gym pass benefit for all workers", "gym pass benefit for personnel", "gym pass benefits for personnel"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["gym pass benefits for employees", "gym pass benefit for all employees", "gym pass benefits for all employees", "gym pass benefit for staff", "gym pass benefits for staff", "gym pass benefit for all staff", "gym pass benefits for all staff", "gym\u2014pass benefit", "gym pass\u2014benefit", "gym\u2014pass benefits", "gym pass\u2014benefits", "gym\u2013pass benefits", "gym pass\u2013benefits", "gym pass-benefits", "gym-pass-benefits", "gym pass-benefits program", "gym-pass benefits program", "gym-pass benefit program", "gym-pass benefit plan", "gym-pass benefits plan", "gym pass benefit programs", "gym pass benefits programs", "gym pass benefits-program", "gym\u2013pass benefit program", "gym\u2014pass benefit program", "a gym pass benefit program", "the gym pass benefit program", "a gym pass benefits program", "gym\u2013pass\u2013benefit", "gym\u2013pass\u2013benefits", "gym\u2014pass\u2014benefit", "gym pass benefit for team", "gym pass benefits for team", "gym pass benefit for the team", "gym pass benefits for the team", "including gym pass benefit", "including gym pass benefits", "includes a gym pass benefit", "includes the gym pass benefit", "including a gym pass benefit", "including the gym pass benefit", "your gym pass benefit", "gym pass benefit packages", "gym pass benefit plans", "gym pass benefits packages", "gym pass benefits plans", "gym pass benefit for everyone", "gym pass benefits for everyone", "gym pass benefit for members", "gym pass benefit for workers", "gym\u2014pass\u2014benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("gym pass benefit.").must).toEqual(onlySql);
  expect(post("gym  pass benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("fitness coaching").must).toEqual([...onlySql, { skill: "fitness_coaching", level: 2 }]);
  expect(post("wellness coaching").must).toEqual([...onlySql, { skill: "wellness_coaching", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

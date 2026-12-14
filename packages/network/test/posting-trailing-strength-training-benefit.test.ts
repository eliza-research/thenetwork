import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["strength training benefit", "strength training benefit program", "strength training provided benefit", "strength training allowance benefit", "strength training stipend benefit", "strength training coverage benefit", "strength training perk benefit program", "strength training access benefit program", "strength training benefit provided", "employee strength training benefit", "strength training benefits", "strength training benefit included", "strength training benefit package", "includes strength training benefit", "free strength training benefit", "strength training benefit-program", "strength-training benefit-program", "strength training benefit plan", "strength training benefit offered", "strength training benefits program", "strength training-benefit", "strength-training benefit", "strength-training-benefit", "strength training-benefit program", "strength training benefits package", "employee strength training benefits", "strength training benefits included", "strength-training benefits", "strength training benefits plan", "strength training benefits offered", "includes strength training benefits", "free strength training benefits", "a strength training benefit", "the strength training benefit", "(strength training benefit)", "strength training benefit?", "strength training benefit:", "strength\u2013training benefit", "a strength training benefits", "the strength training benefits", "free strength training benefits program", "free strength training benefit program", "including strength training benefit", "including strength training benefits", "includes a strength training benefit", "includes the strength training benefit", "including a strength training benefit", "including the strength training benefit", "your strength training benefit", "strength training benefit packages", "strength training benefit plans", "strength training benefits packages", "strength training benefits plans", "strength training benefit for everyone", "strength training benefits for everyone", "strength training benefit for members", "strength training benefit for workers", "strength\u2014training\u2014benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["strength training benefit available", "strength training benefits available", "our strength training benefit", "with strength training benefit", "strength training\u2013benefit", "strength training benefit for employees", "strength training benefits for employees", "strength training benefit for staff", "strength training benefits for staff", "strength training benefit for all staff", "strength training benefits for all staff", "strength\u2014training benefit", "strength training\u2014benefit", "strength\u2014training benefits", "strength training\u2014benefits", "strength\u2013training benefits", "strength training\u2013benefits", "strength training-benefits", "strength-training-benefits", "strength training-benefits program", "strength-training benefits program", "strength training benefit for all employees", "strength training benefits for all employees", "strength-training benefit program", "strength-training benefit plan", "strength-training benefits plan", "strength training benefit programs", "strength training benefits programs", "strength training benefits-program", "strength\u2013training benefit program", "strength\u2014training benefit program", "a strength training benefit program", "the strength training benefit program", "a strength training benefits program", "strength\u2013training\u2013benefit", "strength\u2013training\u2013benefits", "strength\u2014training\u2014benefit", "strength training benefit for team", "strength training benefits for team", "strength training benefit for the team", "strength training benefits for the team"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("strength training benefit.").must).toEqual(onlySql);
  expect(post("strength  training benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("fitness coaching").must).toEqual([...onlySql, { skill: "fitness_coaching", level: 2 }]);
  expect(post("wellness coaching").must).toEqual([...onlySql, { skill: "wellness_coaching", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

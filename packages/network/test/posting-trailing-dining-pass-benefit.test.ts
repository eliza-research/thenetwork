import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["dining pass benefit", "dining pass benefit program", "dining pass provided benefit", "dining pass allowance benefit", "dining pass stipend benefit", "dining pass coverage benefit", "dining pass perk benefit program", "dining pass access benefit program", "dining pass benefit provided", "employee dining pass benefit", "dining pass benefit program provided", "dining pass benefits", "dining pass benefit included", "dining pass benefit package", "includes dining pass benefit", "free dining pass benefit", "dining pass benefit-program", "dining-pass benefit-program", "dining pass benefit plan", "dining pass benefit offered", "dining pass benefits program", "dining pass-benefit", "dining-pass benefit", "dining-pass-benefit", "dining pass-benefit program", "dining pass benefits package", "employee dining pass benefits", "dining pass benefits included", "dining-pass benefits", "dining pass benefits plan", "dining pass benefits offered", "includes dining pass benefits", "free dining pass benefits", "a dining pass benefit", "the dining pass benefit", "(dining pass benefit)", "dining pass benefit?", "dining pass benefit:", "dining pass benefits program provided", "dining\u2013pass benefit", "a dining pass benefits", "the dining pass benefits", "free dining pass benefits program", "includes dining pass benefit program", "free dining pass benefit program", "dining pass benefit available", "dining pass benefits available", "employee dining pass benefits program", "our dining pass benefit", "with dining pass benefit", "dining pass\u2013benefit", "dining pass benefit for employees", "dining pass benefits for employees", "dining pass benefit for all employees", "dining pass benefits for all employees", "dining pass benefit for staff", "dining pass benefits for staff", "dining pass benefit for all staff"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["dining pass benefits for all staff", "dining\u2014pass benefit", "dining pass\u2014benefit", "dining\u2014pass benefits", "dining pass\u2014benefits", "dining\u2013pass benefits", "dining pass\u2013benefits", "dining pass-benefits", "dining-pass-benefits", "dining pass-benefits program", "dining-pass benefits program", "dining-pass benefit program", "dining-pass benefit plan", "dining-pass benefits plan", "dining pass benefit programs", "dining pass benefits programs", "dining pass benefits-program", "dining\u2013pass benefit program", "dining\u2014pass benefit program", "a dining pass benefit program", "the dining pass benefit program", "a dining pass benefits program", "dining\u2013pass\u2013benefit", "dining\u2013pass\u2013benefits", "dining\u2014pass\u2014benefit", "dining pass benefit for team", "dining pass benefits for team", "dining pass benefit for the team", "dining pass benefits for the team", "including dining pass benefit", "including dining pass benefits", "includes a dining pass benefit", "includes the dining pass benefit", "including a dining pass benefit", "including the dining pass benefit", "your dining pass benefit", "dining pass benefit packages", "dining pass benefit plans", "dining pass benefits packages", "dining pass benefits plans", "dining pass benefit for everyone", "dining pass benefits for everyone", "dining pass benefit for members", "dining pass benefit for workers", "dining\u2014pass\u2014benefits", "dining pass benefit for team members", "dining pass benefits for team members", "dining pass benefit for the team members", "dining pass benefit for all team members", "dining pass benefit for colleagues", "dining pass benefits for colleagues", "dining pass benefit for teammates", "dining pass benefits for teammates", "dining pass benefits for workers", "dining pass benefit for all workers", "dining pass benefit for personnel", "dining pass benefits for personnel"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("dining pass benefit.").must).toEqual(onlySql);
  expect(post("dining  pass benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("catering operations").must).toEqual([...onlySql, { skill: "catering_operations", level: 2 }]);
  expect(post("food service").must).toEqual([...onlySql, { skill: "food_service", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

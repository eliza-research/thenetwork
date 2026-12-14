import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["meal pass benefit", "meal pass benefit program", "meal pass provided benefit", "meal pass allowance benefit", "meal pass stipend benefit", "meal pass coverage benefit", "meal pass perk benefit program", "meal pass access benefit program", "meal pass benefit provided", "employee meal pass benefit", "meal pass benefit program provided", "meal pass benefits", "meal pass benefit included", "meal pass benefit package", "includes meal pass benefit", "free meal pass benefit", "meal pass benefit-program", "meal-pass benefit-program", "meal pass benefit plan", "meal pass benefit offered", "meal pass benefits program", "meal pass-benefit", "meal-pass benefit", "meal-pass-benefit", "meal pass-benefit program", "meal pass benefits package", "employee meal pass benefits", "meal pass benefits included", "meal-pass benefits", "meal pass benefits plan", "meal pass benefits offered", "includes meal pass benefits", "free meal pass benefits", "a meal pass benefit", "the meal pass benefit", "(meal pass benefit)", "meal pass benefit?", "meal pass benefit:", "meal pass benefits program provided", "meal\u2013pass benefit", "a meal pass benefits", "the meal pass benefits", "free meal pass benefits program", "includes meal pass benefit program", "free meal pass benefit program", "meal pass benefit available", "meal pass benefits available", "employee meal pass benefits program", "our meal pass benefit", "with meal pass benefit", "meal pass\u2013benefit", "meal pass benefit for employees", "meal pass benefits for employees", "meal pass benefit for all employees", "meal pass benefits for all employees", "meal pass benefit for staff", "meal pass benefits for staff", "meal pass benefit for all staff", "meal pass benefits for all staff", "meal\u2014pass benefit", "meal pass\u2014benefit", "meal\u2014pass benefits", "meal pass\u2014benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["meal\u2013pass benefits", "meal pass\u2013benefits", "meal pass-benefits", "meal-pass-benefits", "meal pass-benefits program", "meal-pass benefits program", "meal-pass benefit program", "meal-pass benefit plan", "meal-pass benefits plan", "meal pass benefit programs", "meal pass benefits programs", "meal pass benefits-program", "meal\u2013pass benefit program", "meal\u2014pass benefit program", "a meal pass benefit program", "the meal pass benefit program", "a meal pass benefits program", "meal\u2013pass\u2013benefit", "meal\u2013pass\u2013benefits", "meal\u2014pass\u2014benefit", "meal pass benefit for team", "meal pass benefits for team", "meal pass benefit for the team", "meal pass benefits for the team", "including meal pass benefit", "including meal pass benefits", "includes a meal pass benefit", "includes the meal pass benefit", "including a meal pass benefit", "including the meal pass benefit", "your meal pass benefit", "meal pass benefit packages", "meal pass benefit plans", "meal pass benefits packages", "meal pass benefits plans", "meal pass benefit for everyone", "meal pass benefits for everyone", "meal pass benefit for members", "meal pass benefit for workers", "meal\u2014pass\u2014benefits", "meal pass benefit for team members", "meal pass benefits for team members", "meal pass benefit for the team members", "meal pass benefits for the team members", "meal pass benefit for all team members", "meal pass benefit for colleagues", "meal pass benefits for colleagues", "meal pass benefit for teammates", "meal pass benefits for teammates", "meal pass benefits for workers", "meal pass benefit for all workers", "meal pass benefit for personnel", "meal pass benefits for personnel", "meal pass benefits for all workers", "meal pass benefits for all team members", "meal pass benefit for all colleagues", "meal pass benefits for all colleagues", "meal pass benefit for all teammates", "meal pass benefits for all teammates", "meal pass benefit for all personnel", "meal pass benefits for all personnel", "meal pass benefits for all members", "meal pass benefit for all members"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("meal pass benefit.").must).toEqual(onlySql);
  expect(post("meal  pass benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("catering operations").must).toEqual([...onlySql, { skill: "catering_operations", level: 2 }]);
  expect(post("food service").must).toEqual([...onlySql, { skill: "food_service", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

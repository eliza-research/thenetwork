import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["meal credit benefit", "meal credit benefit program", "meal credit provided benefit", "meal credit allowance benefit", "meal credit stipend benefit", "meal credit coverage benefit", "meal credit perk benefit program", "meal credit access benefit program", "meal credit benefit provided", "employee meal credit benefit", "meal credit benefit program provided", "meal credit benefits", "meal credit benefit included", "meal credit benefit package", "includes meal credit benefit", "free meal credit benefit", "meal credit benefit-program", "meal-credit benefit-program", "meal credit benefit plan", "meal credit benefit offered", "meal credit benefits program", "meal credit-benefit", "meal-credit benefit", "meal-credit-benefit", "meal credit-benefit program", "meal credit benefits package", "employee meal credit benefits", "meal credit benefits included", "meal-credit benefits", "meal credit benefits plan", "meal credit benefits offered", "includes meal credit benefits", "free meal credit benefits", "a meal credit benefit", "the meal credit benefit", "(meal credit benefit)", "meal credit benefit?", "meal credit benefit:", "meal credit benefits program provided", "meal\u2013credit benefit", "a meal credit benefits", "the meal credit benefits", "free meal credit benefits program", "includes meal credit benefit program", "free meal credit benefit program", "meal credit benefit available", "meal credit benefits available", "employee meal credit benefits program", "our meal credit benefit", "with meal credit benefit", "meal credit\u2013benefit", "meal credit benefit for employees", "meal credit benefit for team members", "meal credit benefits for team members", "meal credit benefit for the team members", "meal credit benefit for all team members", "meal credit benefit for colleagues", "meal credit benefits for colleagues", "meal credit benefit for teammates", "meal credit benefits for teammates", "meal credit benefits for workers", "meal credit benefit for all workers", "meal credit benefit for personnel", "meal credit benefits for personnel"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["meal credit benefits for employees", "meal credit benefit for all employees", "meal credit benefits for all employees", "meal credit benefit for staff", "meal credit benefits for staff", "meal credit benefit for all staff", "meal credit benefits for all staff", "meal\u2014credit benefit", "meal credit\u2014benefit", "meal\u2014credit benefits", "meal credit\u2014benefits", "meal\u2013credit benefits", "meal credit\u2013benefits", "meal credit-benefits", "meal-credit-benefits", "meal credit-benefits program", "meal-credit benefits program", "meal-credit benefit program", "meal-credit benefit plan", "meal-credit benefits plan", "meal credit benefit programs", "meal credit benefits programs", "meal credit benefits-program", "meal\u2013credit benefit program", "meal\u2014credit benefit program", "a meal credit benefit program", "the meal credit benefit program", "a meal credit benefits program", "meal\u2013credit\u2013benefit", "meal\u2013credit\u2013benefits", "meal\u2014credit\u2014benefit", "meal credit benefit for team", "meal credit benefits for team", "meal credit benefit for the team", "meal credit benefits for the team", "including meal credit benefit", "including meal credit benefits", "includes a meal credit benefit", "includes the meal credit benefit", "including a meal credit benefit", "including the meal credit benefit", "your meal credit benefit", "meal credit benefit packages", "meal credit benefit plans", "meal credit benefits packages", "meal credit benefits plans", "meal credit benefit for everyone", "meal credit benefits for everyone", "meal credit benefit for members", "meal credit benefit for workers", "meal\u2014credit\u2014benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("meal credit benefit.").must).toEqual(onlySql);
  expect(post("meal  credit benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("catering operations").must).toEqual([...onlySql, { skill: "catering_operations", level: 2 }]);
  expect(post("food service").must).toEqual([...onlySql, { skill: "food_service", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

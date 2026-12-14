import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["dining credit benefit", "dining credit benefit program", "dining credit provided benefit", "dining credit allowance benefit", "dining credit stipend benefit", "dining credit coverage benefit", "dining credit perk benefit program", "dining credit access benefit program", "dining credit benefit provided", "employee dining credit benefit", "dining credit benefit program provided", "dining credit benefits", "dining credit benefit included", "dining credit benefit package", "includes dining credit benefit", "free dining credit benefit", "dining credit benefit-program", "dining-credit benefit-program", "dining credit benefit plan", "dining credit benefit offered", "dining credit benefits program", "dining credit-benefit", "dining-credit benefit", "dining-credit-benefit", "dining credit-benefit program", "dining credit benefits package", "employee dining credit benefits", "dining credit benefits included", "dining-credit benefits", "dining credit benefits plan", "dining credit benefits offered", "includes dining credit benefits", "free dining credit benefits", "a dining credit benefit", "the dining credit benefit", "(dining credit benefit)", "dining credit benefit?", "dining credit benefit:", "dining credit benefits program provided", "dining\u2013credit benefit", "a dining credit benefits", "the dining credit benefits", "free dining credit benefits program", "includes dining credit benefit program", "free dining credit benefit program", "dining credit benefit available", "dining credit benefits available", "employee dining credit benefits program", "our dining credit benefit", "with dining credit benefit", "dining credit\u2013benefit", "dining credit benefit for employees", "dining credit benefits for employees", "dining credit benefit for all employees", "dining credit benefits for all employees", "dining credit benefit for staff", "dining credit benefits for staff"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["dining credit benefit for all staff", "dining credit benefits for all staff", "dining\u2014credit benefit", "dining credit\u2014benefit", "dining\u2014credit benefits", "dining credit\u2014benefits", "dining\u2013credit benefits", "dining credit\u2013benefits", "dining credit-benefits", "dining-credit-benefits", "dining credit-benefits program", "dining-credit benefits program", "dining-credit benefit program", "dining-credit benefit plan", "dining-credit benefits plan", "dining credit benefit programs", "dining credit benefits programs", "dining credit benefits-program", "dining\u2013credit benefit program", "dining\u2014credit benefit program", "a dining credit benefit program", "the dining credit benefit program", "a dining credit benefits program", "dining\u2013credit\u2013benefit", "dining\u2013credit\u2013benefits", "dining\u2014credit\u2014benefit", "dining credit benefit for team", "dining credit benefits for team", "dining credit benefit for the team", "dining credit benefits for the team", "including dining credit benefit", "including dining credit benefits", "includes a dining credit benefit", "includes the dining credit benefit", "including a dining credit benefit", "including the dining credit benefit", "your dining credit benefit", "dining credit benefit packages", "dining credit benefit plans", "dining credit benefits packages", "dining credit benefits plans", "dining credit benefit for everyone", "dining credit benefits for everyone", "dining credit benefit for members", "dining credit benefit for workers", "dining\u2014credit\u2014benefits", "dining credit benefit for team members", "dining credit benefits for team members", "dining credit benefit for colleagues", "dining credit benefits for colleagues", "dining credit benefit for teammates", "dining credit benefits for teammates", "dining credit benefits for workers", "dining credit benefit for all workers", "dining credit benefit for personnel", "dining credit benefits for personnel"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("dining credit benefit.").must).toEqual(onlySql);
  expect(post("dining  credit benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("catering operations").must).toEqual([...onlySql, { skill: "catering_operations", level: 2 }]);
  expect(post("food service").must).toEqual([...onlySql, { skill: "food_service", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

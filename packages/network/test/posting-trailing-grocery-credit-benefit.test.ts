import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["grocery credit benefit", "grocery credit benefit program", "grocery credit provided benefit", "grocery credit allowance benefit", "grocery credit stipend benefit", "grocery credit coverage benefit", "grocery credit perk benefit program", "grocery credit access benefit program", "grocery credit benefit provided", "employee grocery credit benefit", "grocery credit benefit program provided", "grocery credit benefits", "grocery credit benefit included", "grocery credit benefit package", "includes grocery credit benefit", "free grocery credit benefit", "grocery credit benefit-program", "grocery-credit benefit-program", "grocery credit benefit plan", "grocery credit benefit offered", "grocery credit benefits program", "grocery credit-benefit", "grocery-credit benefit", "grocery-credit-benefit", "grocery credit-benefit program", "grocery credit benefits package", "employee grocery credit benefits", "grocery credit benefits included", "grocery-credit benefits", "grocery credit benefits plan", "grocery credit benefits offered", "includes grocery credit benefits", "free grocery credit benefits", "a grocery credit benefit", "the grocery credit benefit", "(grocery credit benefit)", "grocery credit benefit?", "grocery credit benefit:", "grocery credit benefits program provided", "grocery\u2013credit benefit", "a grocery credit benefits", "the grocery credit benefits", "free grocery credit benefits program", "includes grocery credit benefit program", "free grocery credit benefit program", "grocery credit benefit available", "grocery credit benefits available", "employee grocery credit benefits program", "our grocery credit benefit", "with grocery credit benefit", "grocery credit\u2013benefit", "grocery credit benefit for employees"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["grocery credit benefits for employees", "grocery credit benefit for all employees", "grocery credit benefit for staff", "grocery credit benefits for staff", "grocery credit benefit for all staff", "grocery credit benefits for all staff", "grocery\u2014credit benefit", "grocery credit\u2014benefit", "grocery\u2014credit benefits", "grocery credit\u2014benefits", "grocery\u2013credit benefits", "grocery credit\u2013benefits", "grocery credit-benefits", "grocery-credit-benefits", "grocery credit-benefits program", "grocery-credit benefits program", "grocery credit benefits for all employees", "grocery-credit benefit program", "grocery-credit benefit plan", "grocery-credit benefits plan", "grocery credit benefit programs", "grocery credit benefits programs", "grocery credit benefits-program", "grocery\u2013credit benefit program", "grocery\u2014credit benefit program", "a grocery credit benefit program", "the grocery credit benefit program", "a grocery credit benefits program", "grocery\u2013credit\u2013benefit", "grocery\u2013credit\u2013benefits", "grocery\u2014credit\u2014benefit", "grocery credit benefit for team", "grocery credit benefits for team", "grocery credit benefit for the team", "grocery credit benefits for the team", "including grocery credit benefit", "including grocery credit benefits", "includes a grocery credit benefit", "includes the grocery credit benefit", "including a grocery credit benefit", "including the grocery credit benefit", "your grocery credit benefit", "grocery credit benefit packages", "grocery credit benefit plans", "grocery credit benefits packages", "grocery credit benefits plans", "grocery credit benefit for everyone", "grocery credit benefits for everyone", "grocery credit benefit for members", "grocery credit benefit for workers", "grocery\u2014credit\u2014benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("grocery credit benefit.").must).toEqual(onlySql);
  expect(post("grocery  credit benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("catering operations").must).toEqual([...onlySql, { skill: "catering_operations", level: 2 }]);
  expect(post("food service").must).toEqual([...onlySql, { skill: "food_service", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

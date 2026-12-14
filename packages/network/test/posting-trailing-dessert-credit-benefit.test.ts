import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["dessert credit benefit", "dessert credit benefit program", "dessert credit provided benefit", "dessert credit allowance benefit", "dessert credit stipend benefit", "dessert credit coverage benefit", "dessert credit perk benefit program", "dessert credit access benefit program", "dessert credit benefit provided", "employee dessert credit benefit", "dessert credit benefit program provided", "dessert credit benefits", "dessert credit benefit included", "dessert credit benefit package", "includes dessert credit benefit", "free dessert credit benefit", "dessert credit benefit-program", "dessert-credit benefit-program", "dessert credit benefit plan", "dessert credit benefit offered", "dessert credit benefits program", "dessert credit-benefit", "dessert-credit benefit", "dessert-credit-benefit", "dessert credit-benefit program", "dessert credit benefits package", "employee dessert credit benefits", "dessert credit benefits included", "dessert-credit benefits", "dessert credit benefits plan", "dessert credit benefits offered", "includes dessert credit benefits", "free dessert credit benefits", "a dessert credit benefit", "the dessert credit benefit", "(dessert credit benefit)", "dessert credit benefit?", "dessert credit benefit:", "dessert credit benefits program provided", "dessert\u2013credit benefit", "a dessert credit benefits", "the dessert credit benefits", "free dessert credit benefits program", "includes dessert credit benefit program", "free dessert credit benefit program", "dessert credit benefit available", "dessert credit benefits available", "employee dessert credit benefits program", "our dessert credit benefit", "with dessert credit benefit", "dessert credit\u2013benefit", "dessert credit benefit for employees", "dessert credit benefits for employees", "dessert credit benefit for all employees", "dessert credit benefit for staff", "dessert credit benefits for staff", "dessert credit benefit for all staff"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["dessert credit benefits for all staff", "dessert\u2014credit benefit", "dessert credit\u2014benefit", "dessert\u2014credit benefits", "dessert credit\u2014benefits", "dessert\u2013credit benefits", "dessert credit\u2013benefits", "dessert credit-benefits", "dessert-credit-benefits", "dessert credit-benefits program", "dessert-credit benefits program", "dessert credit benefits for all employees", "dessert-credit benefit program", "dessert-credit benefit plan", "dessert-credit benefits plan", "dessert credit benefit programs", "dessert credit benefits programs", "dessert credit benefits-program", "dessert\u2013credit benefit program", "dessert\u2014credit benefit program", "a dessert credit benefit program", "the dessert credit benefit program", "a dessert credit benefits program", "dessert\u2013credit\u2013benefit", "dessert\u2013credit\u2013benefits", "dessert\u2014credit\u2014benefit", "dessert credit benefit for team", "dessert credit benefits for team", "dessert credit benefit for the team", "dessert credit benefits for the team", "including dessert credit benefit", "including dessert credit benefits", "includes a dessert credit benefit", "includes the dessert credit benefit", "including a dessert credit benefit", "including the dessert credit benefit", "your dessert credit benefit", "dessert credit benefit packages", "dessert credit benefit plans", "dessert credit benefits packages", "dessert credit benefits plans", "dessert credit benefit for everyone", "dessert credit benefits for everyone", "dessert credit benefit for members", "dessert credit benefit for workers", "dessert\u2014credit\u2014benefits", "dessert credit benefit for team members", "dessert credit benefits for team members", "dessert credit benefit for colleagues", "dessert credit benefits for colleagues", "dessert credit benefit for teammates", "dessert credit benefits for teammates", "dessert credit benefits for workers", "dessert credit benefit for all workers", "dessert credit benefit for personnel", "dessert credit benefits for personnel"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("dessert credit benefit.").must).toEqual(onlySql);
  expect(post("dessert  credit benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("catering operations").must).toEqual([...onlySql, { skill: "catering_operations", level: 2 }]);
  expect(post("food service").must).toEqual([...onlySql, { skill: "food_service", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

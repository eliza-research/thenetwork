import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["dinner credit benefit", "dinner credit benefit program", "dinner credit provided benefit", "dinner credit allowance benefit", "dinner credit stipend benefit", "dinner credit coverage benefit", "dinner credit perk benefit program", "dinner credit access benefit program", "dinner credit benefit provided", "employee dinner credit benefit", "dinner credit benefit program provided", "dinner credit benefits", "dinner credit benefit included", "dinner credit benefit package", "includes dinner credit benefit", "free dinner credit benefit", "dinner credit benefit-program", "dinner-credit benefit-program", "dinner credit benefit plan", "dinner credit benefit offered", "dinner credit benefits program", "dinner credit-benefit", "dinner-credit benefit", "dinner-credit-benefit", "dinner credit-benefit program", "dinner credit benefits package", "employee dinner credit benefits", "dinner credit benefits included", "dinner-credit benefits", "dinner credit benefits plan", "dinner credit benefits offered", "includes dinner credit benefits", "free dinner credit benefits", "a dinner credit benefit", "the dinner credit benefit", "(dinner credit benefit)", "dinner credit benefit?", "dinner credit benefit:", "dinner credit benefits program provided", "dinner\u2013credit benefit", "a dinner credit benefits", "the dinner credit benefits", "free dinner credit benefits program", "includes dinner credit benefit program", "free dinner credit benefit program", "dinner credit benefit available", "dinner credit benefits available", "employee dinner credit benefits program", "our dinner credit benefit", "with dinner credit benefit", "dinner credit\u2013benefit", "dinner credit benefit for employees", "dinner credit benefit for team members", "dinner credit benefits for team members", "dinner credit benefit for colleagues", "dinner credit benefits for colleagues", "dinner credit benefit for teammates", "dinner credit benefits for teammates", "dinner credit benefits for workers", "dinner credit benefit for all workers", "dinner credit benefit for personnel", "dinner credit benefits for personnel", "dinner credit benefits for all workers", "dinner credit benefit for all colleagues", "dinner credit benefit for all teammates", "dinner credit benefits for all teammates", "dinner credit benefit for all personnel", "dinner credit benefits for all personnel", "dinner credit benefits for all members", "dinner credit benefit for all members"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["dinner credit benefits for employees", "dinner credit benefit for all employees", "dinner credit benefits for all employees", "dinner credit benefit for staff", "dinner credit benefits for staff", "dinner credit benefit for all staff", "dinner credit benefits for all staff", "dinner\u2014credit benefit", "dinner credit\u2014benefit", "dinner\u2014credit benefits", "dinner credit\u2014benefits", "dinner\u2013credit benefits", "dinner credit\u2013benefits", "dinner credit-benefits", "dinner-credit-benefits", "dinner credit-benefits program", "dinner-credit benefits program", "dinner-credit benefit program", "dinner-credit benefit plan", "dinner-credit benefits plan", "dinner credit benefit programs", "dinner credit benefits programs", "dinner credit benefits-program", "dinner\u2013credit benefit program", "dinner\u2014credit benefit program", "a dinner credit benefit program", "the dinner credit benefit program", "a dinner credit benefits program", "dinner\u2013credit\u2013benefit", "dinner\u2013credit\u2013benefits", "dinner\u2014credit\u2014benefit", "dinner credit benefit for team", "dinner credit benefits for team", "dinner credit benefit for the team", "dinner credit benefits for the team", "including dinner credit benefit", "including dinner credit benefits", "includes a dinner credit benefit", "includes the dinner credit benefit", "including a dinner credit benefit", "including the dinner credit benefit", "your dinner credit benefit", "dinner credit benefit packages", "dinner credit benefit plans", "dinner credit benefits packages", "dinner credit benefits plans", "dinner credit benefit for everyone", "dinner credit benefits for everyone", "dinner credit benefit for members", "dinner credit benefit for workers", "dinner\u2014credit\u2014benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("dinner credit benefit.").must).toEqual(onlySql);
  expect(post("dinner  credit benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("catering operations").must).toEqual([...onlySql, { skill: "catering_operations", level: 2 }]);
  expect(post("food service").must).toEqual([...onlySql, { skill: "food_service", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

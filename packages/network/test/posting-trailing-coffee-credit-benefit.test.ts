import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["coffee credit benefit", "coffee credit benefit program", "coffee credit provided benefit", "coffee credit allowance benefit", "coffee credit stipend benefit", "coffee credit coverage benefit", "coffee credit perk benefit program", "coffee credit access benefit program", "coffee credit benefit provided", "employee coffee credit benefit", "coffee credit benefit program provided", "coffee credit benefits", "coffee credit benefit included", "coffee credit benefit package", "includes coffee credit benefit", "free coffee credit benefit", "coffee credit benefit-program", "coffee-credit benefit-program", "coffee credit benefit plan", "coffee credit benefit offered", "coffee credit benefits program", "coffee credit-benefit", "coffee-credit benefit", "coffee-credit-benefit", "coffee credit-benefit program", "coffee credit benefits package", "employee coffee credit benefits", "coffee credit benefits included", "coffee-credit benefits", "coffee credit benefits plan", "coffee credit benefits offered", "includes coffee credit benefits", "free coffee credit benefits", "a coffee credit benefit", "the coffee credit benefit", "(coffee credit benefit)", "coffee credit benefit?", "coffee credit benefit:", "coffee credit benefits program provided", "coffee\u2013credit benefit", "a coffee credit benefits", "the coffee credit benefits", "free coffee credit benefits program", "includes coffee credit benefit program", "free coffee credit benefit program", "coffee credit benefit available", "coffee credit benefits available", "employee coffee credit benefits program", "our coffee credit benefit", "with coffee credit benefit", "coffee credit\u2013benefit", "coffee credit benefit for employees", "coffee credit benefit for team members", "coffee credit benefits for team members", "coffee credit benefit for colleagues", "coffee credit benefits for colleagues", "coffee credit benefit for teammates", "coffee credit benefits for teammates", "coffee credit benefits for workers", "coffee credit benefit for all workers", "coffee credit benefit for personnel", "coffee credit benefits for personnel", "coffee credit benefits for all workers", "coffee credit benefit for all colleagues", "coffee credit benefit for all teammates", "coffee credit benefits for all teammates", "coffee credit benefit for all personnel", "coffee credit benefits for all personnel", "coffee credit benefits for all members", "coffee credit benefit for all members"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["coffee credit benefits for employees", "coffee credit benefit for all employees", "coffee credit benefits for all employees", "coffee credit benefit for staff", "coffee credit benefits for staff", "coffee credit benefit for all staff", "coffee credit benefits for all staff", "coffee\u2014credit benefit", "coffee credit\u2014benefit", "coffee\u2014credit benefits", "coffee credit\u2014benefits", "coffee\u2013credit benefits", "coffee credit\u2013benefits", "coffee credit-benefits", "coffee-credit-benefits", "coffee credit-benefits program", "coffee-credit benefits program", "coffee-credit benefit program", "coffee-credit benefit plan", "coffee-credit benefits plan", "coffee credit benefit programs", "coffee credit benefits programs", "coffee credit benefits-program", "coffee\u2013credit benefit program", "coffee\u2014credit benefit program", "a coffee credit benefit program", "the coffee credit benefit program", "a coffee credit benefits program", "coffee\u2013credit\u2013benefit", "coffee\u2013credit\u2013benefits", "coffee\u2014credit\u2014benefit", "coffee credit benefit for team", "coffee credit benefits for team", "coffee credit benefit for the team", "coffee credit benefits for the team", "including coffee credit benefit", "including coffee credit benefits", "includes a coffee credit benefit", "includes the coffee credit benefit", "including a coffee credit benefit", "including the coffee credit benefit", "your coffee credit benefit", "coffee credit benefit packages", "coffee credit benefit plans", "coffee credit benefits packages", "coffee credit benefits plans", "coffee credit benefit for everyone", "coffee credit benefits for everyone", "coffee credit benefit for members", "coffee credit benefit for workers", "coffee\u2014credit\u2014benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("coffee credit benefit.").must).toEqual(onlySql);
  expect(post("coffee  credit benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("catering operations").must).toEqual([...onlySql, { skill: "catering_operations", level: 2 }]);
  expect(post("food service").must).toEqual([...onlySql, { skill: "food_service", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

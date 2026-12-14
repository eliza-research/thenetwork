import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["snack credit benefit", "snack credit benefit program", "snack credit provided benefit", "snack credit allowance benefit", "snack credit stipend benefit", "snack credit coverage benefit", "snack credit perk benefit program", "snack credit access benefit program", "snack credit benefit provided", "employee snack credit benefit", "snack credit benefit program provided", "snack credit benefits", "snack credit benefit included", "snack credit benefit package", "includes snack credit benefit", "free snack credit benefit", "snack credit benefit-program", "snack-credit benefit-program", "snack credit benefit plan", "snack credit benefit offered", "snack credit benefits program", "snack credit-benefit", "snack-credit benefit", "snack-credit-benefit", "snack credit-benefit program", "snack credit benefits package", "employee snack credit benefits", "snack credit benefits included", "snack-credit benefits", "snack credit benefits plan", "snack credit benefits offered", "includes snack credit benefits", "free snack credit benefits", "a snack credit benefit", "the snack credit benefit", "(snack credit benefit)", "snack credit benefit?", "snack credit benefit:", "snack credit benefits program provided", "snack\u2013credit benefit", "a snack credit benefits", "the snack credit benefits", "free snack credit benefits program", "includes snack credit benefit program", "free snack credit benefit program", "snack credit benefit available", "snack credit benefits available", "employee snack credit benefits program", "our snack credit benefit", "with snack credit benefit", "snack credit\u2013benefit", "snack credit benefit for employees"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["snack credit benefits for employees", "snack credit benefit for all employees", "snack credit benefits for all employees", "snack credit benefit for staff", "snack credit benefits for staff", "snack credit benefit for all staff", "snack credit benefits for all staff", "snack\u2014credit benefit", "snack credit\u2014benefit", "snack\u2014credit benefits", "snack credit\u2014benefits", "snack\u2013credit benefits", "snack credit\u2013benefits", "snack credit-benefits", "snack-credit-benefits", "snack credit-benefits program", "snack-credit benefits program", "snack-credit benefit program", "snack-credit benefit plan", "snack-credit benefits plan", "snack credit benefit programs", "snack credit benefits programs", "snack credit benefits-program", "snack\u2013credit benefit program", "snack\u2014credit benefit program", "a snack credit benefit program", "the snack credit benefit program", "a snack credit benefits program", "snack\u2013credit\u2013benefit", "snack\u2013credit\u2013benefits", "snack\u2014credit\u2014benefit", "snack credit benefit for team", "snack credit benefits for team", "snack credit benefit for the team", "snack credit benefits for the team", "including snack credit benefit", "including snack credit benefits", "includes a snack credit benefit", "includes the snack credit benefit", "including a snack credit benefit", "including the snack credit benefit", "your snack credit benefit", "snack credit benefit packages", "snack credit benefit plans", "snack credit benefits packages", "snack credit benefits plans", "snack credit benefit for everyone", "snack credit benefits for everyone", "snack credit benefit for members", "snack credit benefit for workers", "snack\u2014credit\u2014benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("snack credit benefit.").must).toEqual(onlySql);
  expect(post("snack  credit benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("catering operations").must).toEqual([...onlySql, { skill: "catering_operations", level: 2 }]);
  expect(post("food service").must).toEqual([...onlySql, { skill: "food_service", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

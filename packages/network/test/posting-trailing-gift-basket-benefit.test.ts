import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["gift basket benefit", "gift basket benefit program", "gift basket provided benefit", "gift basket allowance benefit", "gift basket stipend benefit", "gift basket coverage benefit", "gift basket perk benefit program", "gift basket access benefit program", "gift basket benefit provided", "employee gift basket benefit", "gift basket benefit program provided", "gift basket benefits", "gift basket benefit included", "gift basket benefit package", "includes gift basket benefit", "free gift basket benefit", "gift basket benefit-program", "gift-basket benefit-program", "gift basket benefit plan", "gift basket benefit offered", "gift basket benefits program", "gift basket-benefit", "gift-basket benefit", "gift-basket-benefit", "gift basket-benefit program", "gift basket benefits package", "employee gift basket benefits", "gift basket benefits included", "gift-basket benefits", "gift basket benefits plan", "gift basket benefits offered", "includes gift basket benefits", "free gift basket benefits", "a gift basket benefit", "the gift basket benefit", "(gift basket benefit)", "gift basket benefit?", "gift basket benefit:", "gift basket benefits program provided", "gift\u2013basket benefit", "a gift basket benefits", "the gift basket benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["free gift basket benefits program", "includes gift basket benefit program", "free gift basket benefit program", "gift basket benefit available", "gift basket benefits available", "employee gift basket benefits program", "our gift basket benefit", "with gift basket benefit", "gift basket\u2013benefit", "gift basket benefit for employees", "gift basket benefits for employees", "gift basket benefit for all employees", "gift basket benefits for all employees", "gift basket benefit for staff", "gift basket benefits for staff", "gift basket benefit for all staff", "gift basket benefits for all staff", "gift\u2014basket benefit", "gift basket\u2014benefit", "gift\u2014basket benefits", "gift basket\u2014benefits", "gift\u2013basket benefits", "gift basket\u2013benefits", "gift basket-benefits", "gift-basket-benefits", "gift basket-benefits program", "gift-basket benefits program", "gift-basket benefit program", "gift-basket benefit plan", "gift-basket benefits plan", "gift basket benefit programs", "gift basket benefits programs", "gift basket benefits-program", "gift\u2013basket benefit program", "gift\u2014basket benefit program", "a gift basket benefit program", "the gift basket benefit program", "a gift basket benefits program", "gift\u2013basket\u2013benefit", "gift\u2013basket\u2013benefits", "gift\u2014basket\u2014benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("gift basket benefit.").must).toEqual(onlySql);
  expect(post("gift  basket benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("recruiting coordination").must).toEqual([...onlySql, { skill: "recruiting_coordination", level: 2 }]);
  expect(post("community outreach").must).toEqual([...onlySql, { skill: "community_outreach", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

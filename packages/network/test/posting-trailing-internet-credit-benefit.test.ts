import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["internet credit benefit", "internet credit benefit program", "internet credit provided benefit", "internet credit allowance benefit", "internet credit stipend benefit", "internet credit coverage benefit", "internet credit perk benefit program", "internet credit access benefit program", "internet credit benefit provided", "employee internet credit benefit", "internet credit benefit program provided", "internet credit benefits", "internet credit benefit included", "internet credit benefit package", "includes internet credit benefit", "free internet credit benefit", "internet credit benefit-program", "internet-credit benefit-program", "internet credit benefit plan", "internet credit benefit offered", "internet credit benefits program", "internet credit-benefit", "internet-credit benefit", "internet-credit-benefit", "internet credit-benefit program", "internet credit benefits package", "employee internet credit benefits", "internet credit benefits included", "internet-credit benefits", "internet credit benefits plan", "internet credit benefits offered", "includes internet credit benefits", "free internet credit benefits", "a internet credit benefit", "the internet credit benefit", "(internet credit benefit)", "internet credit benefit?", "internet credit benefit:", "internet\u2013credit benefit", "a internet credit benefits", "the internet credit benefits", "free internet credit benefits program", "includes internet credit benefit program", "free internet credit benefit program", "internet credit benefit available", "internet credit benefits available", "our internet credit benefit", "with internet credit benefit", "internet credit\u2013benefit", "internet credit benefit for employees", "internet credit benefits for employees"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["internet credit benefit for staff", "internet credit benefits for staff", "internet credit benefit for all staff", "internet credit benefits for all staff", "internet\u2014credit benefit", "internet credit\u2014benefit", "internet\u2014credit benefits", "internet credit\u2014benefits", "internet\u2013credit benefits", "internet credit\u2013benefits", "internet credit-benefits", "internet-credit-benefits", "internet credit-benefits program", "internet-credit benefits program", "internet credit benefit for all employees", "internet credit benefits for all employees", "internet-credit benefit program", "internet-credit benefit plan", "internet-credit benefits plan", "internet credit benefit programs", "internet credit benefits programs", "internet credit benefits-program", "internet\u2013credit benefit program", "internet\u2014credit benefit program", "a internet credit benefit program", "the internet credit benefit program", "a internet credit benefits program", "internet\u2013credit\u2013benefit", "internet\u2013credit\u2013benefits", "internet\u2014credit\u2014benefit", "internet credit benefit for team", "internet credit benefits for team", "internet credit benefit for the team", "internet credit benefits for the team", "including internet credit benefit", "including internet credit benefits", "includes a internet credit benefit", "includes the internet credit benefit", "including a internet credit benefit", "including the internet credit benefit", "your internet credit benefit", "internet credit benefit packages", "internet credit benefit plans", "internet credit benefits packages", "internet credit benefits plans", "internet credit benefit for everyone", "internet credit benefits for everyone", "internet credit benefit for members", "internet credit benefit for workers", "internet\u2014credit\u2014benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("internet credit benefit.").must).toEqual(onlySql);
  expect(post("internet  credit benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("device management").must).toEqual([...onlySql, { skill: "device_management", level: 2 }]);
  expect(post("inventory management").must).toEqual([...onlySql, { skill: "inventory_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["data credit benefit", "data credit benefit program", "data credit provided benefit", "data credit allowance benefit", "data credit stipend benefit", "data credit coverage benefit", "data credit perk benefit program", "data credit access benefit program", "data credit benefit provided", "employee data credit benefit", "data credit benefit program provided", "data credit benefits", "data credit benefit included", "data credit benefit package", "includes data credit benefit", "free data credit benefit", "data credit benefit-program", "data-credit benefit-program", "data credit benefit plan", "data credit benefit offered", "data credit benefits program", "data credit-benefit", "data-credit benefit", "data-credit-benefit", "data credit-benefit program", "data credit benefits package", "employee data credit benefits", "data credit benefits included", "data-credit benefits", "data credit benefits plan", "data credit benefits offered", "includes data credit benefits", "free data credit benefits", "a data credit benefit", "the data credit benefit", "(data credit benefit)", "data credit benefit?", "data credit benefit:", "data credit benefits program provided", "data\u2013credit benefit", "a data credit benefits", "the data credit benefits", "free data credit benefits program", "includes data credit benefit program", "free data credit benefit program", "data credit benefit available", "data credit benefits available", "employee data credit benefits program", "our data credit benefit", "with data credit benefit", "data credit\u2013benefit", "data credit benefit for employees"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["data credit benefits for employees", "data credit benefit for all employees", "data credit benefits for all employees", "data credit benefit for staff", "data credit benefits for staff", "data credit benefit for all staff", "data credit benefits for all staff", "data\u2014credit benefit", "data credit\u2014benefit", "data\u2014credit benefits", "data credit\u2014benefits", "data\u2013credit benefits", "data credit\u2013benefits", "data credit-benefits", "data-credit-benefits", "data credit-benefits program", "data-credit benefits program", "data-credit benefit program", "data-credit benefit plan", "data-credit benefits plan", "data credit benefit programs", "data credit benefits programs", "data credit benefits-program", "data\u2013credit benefit program", "data\u2014credit benefit program", "a data credit benefit program", "the data credit benefit program", "a data credit benefits program", "data\u2013credit\u2013benefit", "data\u2013credit\u2013benefits", "data\u2014credit\u2014benefit", "data credit benefit for team", "data credit benefits for team", "data credit benefit for the team", "data credit benefits for the team", "including data credit benefit", "including data credit benefits", "includes a data credit benefit", "includes the data credit benefit", "including a data credit benefit", "including the data credit benefit", "your data credit benefit", "data credit benefit packages", "data credit benefit plans", "data credit benefits packages", "data credit benefits plans", "data credit benefit for everyone", "data credit benefits for everyone", "data credit benefit for members", "data credit benefit for workers", "data\u2014credit\u2014benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("data credit benefit.").must).toEqual(onlySql);
  expect(post("data  credit benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("device management").must).toEqual([...onlySql, { skill: "device_management", level: 2 }]);
  expect(post("inventory management").must).toEqual([...onlySql, { skill: "inventory_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

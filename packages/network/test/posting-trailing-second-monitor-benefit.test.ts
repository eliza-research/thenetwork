import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["second monitor benefit", "second monitor benefit program", "second monitor provided benefit", "second monitor allowance benefit", "second monitor stipend benefit", "second monitor coverage benefit", "second monitor perk benefit program", "second monitor access benefit program", "second monitor benefit provided", "employee second monitor benefit", "second monitor benefit program provided", "second monitor benefits", "second monitor benefit included", "second monitor benefit package", "includes second monitor benefit", "free second monitor benefit", "second monitor benefit-program", "second-monitor benefit-program", "second monitor benefit plan", "second monitor benefit offered", "second monitor benefits program", "second monitor-benefit", "second-monitor benefit", "second-monitor-benefit", "second monitor-benefit program", "second monitor benefits package", "employee second monitor benefits", "second monitor benefits included", "second-monitor benefits", "second monitor benefits plan", "second monitor benefits offered", "includes second monitor benefits", "free second monitor benefits", "a second monitor benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["the second monitor benefit", "(second monitor benefit)", "second monitor benefit?", "second monitor benefit:", "second monitor benefits program provided", "second\u2013monitor benefit", "a second monitor benefits", "the second monitor benefits", "free second monitor benefits program", "includes second monitor benefit program", "free second monitor benefit program", "second monitor benefit available", "second monitor benefits available", "employee second monitor benefits program", "our second monitor benefit", "with second monitor benefit", "second monitor\u2013benefit", "second monitor benefit for employees", "second monitor benefits for employees", "second monitor benefit for all employees", "second monitor benefit for staff", "second monitor benefits for staff", "second monitor benefit for all staff", "second monitor benefits for all staff", "second\u2014monitor benefit", "second monitor\u2014benefit", "second\u2014monitor benefits", "second monitor\u2014benefits", "second\u2013monitor benefits", "second monitor\u2013benefits", "second monitor-benefits", "second-monitor-benefits", "second monitor-benefits program", "second-monitor benefits program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("second monitor benefit.").must).toEqual(onlySql);
  expect(post("second  monitor benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("device management").must).toEqual([...onlySql, { skill: "device_management", level: 2 }]);
  expect(post("inventory management").must).toEqual([...onlySql, { skill: "inventory_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

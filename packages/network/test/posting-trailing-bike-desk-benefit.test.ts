import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["bike desk benefit", "bike desk benefit program", "bike desk provided benefit", "bike desk allowance benefit", "bike desk stipend benefit", "bike desk coverage benefit", "bike desk perk benefit program", "bike desk access benefit program", "bike desk benefit provided", "employee bike desk benefit", "bike desk benefit program provided", "bike desk benefits", "bike desk benefit included", "bike desk benefit package", "includes bike desk benefit", "free bike desk benefit", "bike desk benefit-program", "bike-desk benefit-program", "bike desk benefit plan", "bike desk benefit offered", "bike desk benefits program", "bike desk-benefit", "bike-desk benefit", "bike-desk-benefit", "bike desk-benefit program", "bike desk benefits package", "employee bike desk benefits", "bike desk benefits included", "bike-desk benefits", "bike desk benefits plan", "bike desk benefits offered", "includes bike desk benefits", "free bike desk benefits", "a bike desk benefit", "the bike desk benefit", "bike-desk benefit program", "bike-desk benefit plan", "bike-desk benefits plan", "bike desk benefit programs", "bike desk benefits programs", "bike desk benefits-program", "bike\u2013desk benefit program", "bike\u2014desk benefit program", "a bike desk benefit program", "the bike desk benefit program", "a bike desk benefits program", "bike\u2013desk\u2013benefit", "bike\u2013desk\u2013benefits", "bike\u2014desk\u2014benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["(bike desk benefit)", "bike desk benefit?", "bike desk benefit:", "bike desk benefits program provided", "bike\u2013desk benefit", "a bike desk benefits", "the bike desk benefits", "free bike desk benefits program", "includes bike desk benefit program", "free bike desk benefit program", "bike desk benefit available", "bike desk benefits available", "employee bike desk benefits program", "our bike desk benefit", "with bike desk benefit", "bike desk\u2013benefit", "bike desk benefit for employees", "bike desk benefits for employees", "bike desk benefit for all employees", "bike desk benefits for all employees", "bike desk benefit for staff", "bike desk benefits for staff", "bike desk benefit for all staff", "bike desk benefits for all staff", "bike\u2014desk benefit", "bike desk\u2014benefit", "bike\u2014desk benefits", "bike desk\u2014benefits", "bike\u2013desk benefits", "bike desk\u2013benefits", "bike desk-benefits", "bike-desk-benefits", "bike desk-benefits program", "bike-desk benefits program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("bike desk benefit.").must).toEqual(onlySql);
  expect(post("bike  desk benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("event planning").must).toEqual([...onlySql, { skill: "event_planning", level: 2 }]);
  expect(post("facilities management").must).toEqual([...onlySql, { skill: "facilities_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

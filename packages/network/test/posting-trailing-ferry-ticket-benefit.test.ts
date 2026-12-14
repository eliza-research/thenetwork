import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["ferry ticket benefit", "ferry ticket benefit program", "ferry ticket provided benefit", "ferry ticket allowance benefit", "ferry ticket stipend benefit", "ferry ticket coverage benefit", "ferry ticket perk benefit program", "ferry ticket access benefit program", "ferry ticket benefit provided", "employee ferry ticket benefit", "ferry ticket benefit program provided", "ferry ticket benefits", "ferry ticket benefit included", "ferry ticket benefit package", "includes ferry ticket benefit", "free ferry ticket benefit", "ferry ticket benefit-program", "ferry-ticket benefit-program", "ferry ticket benefit plan", "ferry ticket benefit offered", "ferry ticket benefits program", "ferry ticket-benefit", "ferry-ticket benefit", "ferry-ticket-benefit", "ferry ticket-benefit program", "ferry ticket benefits package", "employee ferry ticket benefits", "ferry ticket benefits included", "ferry-ticket benefits", "ferry ticket benefits plan", "ferry ticket benefits offered", "includes ferry ticket benefits", "free ferry ticket benefits", "a ferry ticket benefit", "ferry-ticket benefit program", "ferry-ticket benefit plan", "ferry-ticket benefits plan", "ferry ticket benefit programs", "ferry ticket benefits programs", "ferry ticket benefits-program", "ferry\u2013ticket benefit program", "ferry\u2014ticket benefit program", "a ferry ticket benefit program", "the ferry ticket benefit program", "a ferry ticket benefits program", "ferry\u2013ticket\u2013benefit", "ferry\u2013ticket\u2013benefits", "ferry\u2014ticket\u2014benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["the ferry ticket benefit", "(ferry ticket benefit)", "ferry ticket benefit?", "ferry ticket benefit:", "ferry ticket benefits program provided", "ferry\u2013ticket benefit", "a ferry ticket benefits", "the ferry ticket benefits", "free ferry ticket benefits program", "includes ferry ticket benefit program", "free ferry ticket benefit program", "ferry ticket benefit available", "ferry ticket benefits available", "employee ferry ticket benefits program", "our ferry ticket benefit", "with ferry ticket benefit", "ferry ticket\u2013benefit", "ferry ticket benefit for employees", "ferry ticket benefits for employees", "ferry ticket benefit for all employees", "ferry ticket benefits for all employees", "ferry ticket benefit for staff", "ferry ticket benefits for staff", "ferry ticket benefit for all staff", "ferry ticket benefits for all staff", "ferry\u2014ticket benefit", "ferry ticket\u2014benefit", "ferry\u2014ticket benefits", "ferry ticket\u2014benefits", "ferry\u2013ticket benefits", "ferry ticket\u2013benefits", "ferry ticket-benefits", "ferry-ticket-benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("ferry ticket benefit.").must).toEqual(onlySql);
  expect(post("ferry  ticket benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("fleet management").must).toEqual([...onlySql, { skill: "fleet_management", level: 2 }]);
  expect(post("vehicle maintenance").must).toEqual([...onlySql, { skill: "vehicle_maintenance", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

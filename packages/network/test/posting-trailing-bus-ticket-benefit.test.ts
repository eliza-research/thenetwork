import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["bus ticket benefit", "bus ticket benefit program", "bus ticket provided benefit", "bus ticket allowance benefit", "bus ticket stipend benefit", "bus ticket coverage benefit", "bus ticket perk benefit program", "bus ticket access benefit program", "bus ticket benefit provided", "employee bus ticket benefit", "bus ticket benefit program provided", "bus ticket benefits", "bus ticket benefit included", "bus ticket benefit package", "includes bus ticket benefit", "free bus ticket benefit", "bus ticket benefit-program", "bus-ticket benefit-program", "bus ticket benefit plan", "bus ticket benefit offered", "bus ticket benefits program", "bus ticket-benefit", "bus-ticket benefit", "bus-ticket-benefit", "bus ticket-benefit program", "bus ticket benefits package", "employee bus ticket benefits", "bus ticket benefits included", "bus-ticket benefits", "bus ticket benefits plan", "bus ticket benefits offered", "includes bus ticket benefits", "free bus ticket benefits", "a bus ticket benefit", "bus-ticket benefit program", "bus-ticket benefit plan", "bus-ticket benefits plan", "bus ticket benefit programs", "bus ticket benefits programs", "bus ticket benefits-program", "bus\u2013ticket benefit program", "bus\u2014ticket benefit program", "a bus ticket benefit program", "the bus ticket benefit program", "a bus ticket benefits program", "bus\u2013ticket\u2013benefit", "bus\u2013ticket\u2013benefits", "bus\u2014ticket\u2014benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["the bus ticket benefit", "(bus ticket benefit)", "bus ticket benefit?", "bus ticket benefit:", "bus ticket benefits program provided", "bus\u2013ticket benefit", "a bus ticket benefits", "the bus ticket benefits", "free bus ticket benefits program", "includes bus ticket benefit program", "free bus ticket benefit program", "bus ticket benefit available", "bus ticket benefits available", "employee bus ticket benefits program", "our bus ticket benefit", "with bus ticket benefit", "bus ticket\u2013benefit", "bus ticket benefit for employees", "bus ticket benefits for employees", "bus ticket benefit for all employees", "bus ticket benefits for all employees", "bus ticket benefit for staff", "bus ticket benefits for staff", "bus ticket benefit for all staff", "bus ticket benefits for all staff", "bus\u2014ticket benefit", "bus ticket\u2014benefit", "bus\u2014ticket benefits", "bus ticket\u2014benefits", "bus\u2013ticket benefits", "bus ticket\u2013benefits", "bus ticket-benefits", "bus-ticket-benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("bus ticket benefit.").must).toEqual(onlySql);
  expect(post("bus  ticket benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("fleet management").must).toEqual([...onlySql, { skill: "fleet_management", level: 2 }]);
  expect(post("vehicle maintenance").must).toEqual([...onlySql, { skill: "vehicle_maintenance", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

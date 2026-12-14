import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["garden terrace benefit", "garden terrace benefit program", "garden terrace provided benefit", "garden terrace allowance benefit", "garden terrace stipend benefit", "garden terrace coverage benefit", "garden terrace perk benefit program", "garden terrace access benefit program", "garden terrace benefit provided", "employee garden terrace benefit", "garden terrace benefit program provided", "garden terrace benefits", "garden terrace benefit included", "garden terrace benefit package", "includes garden terrace benefit", "free garden terrace benefit", "garden terrace benefit-program", "garden-terrace benefit-program", "garden terrace benefit plan", "garden terrace benefit offered", "garden terrace benefits program", "garden terrace-benefit", "garden-terrace benefit", "garden-terrace-benefit", "garden terrace-benefit program", "garden terrace benefits package", "employee garden terrace benefits", "garden terrace benefits included", "garden-terrace benefits", "garden terrace benefits plan", "garden terrace benefits offered", "includes garden terrace benefits", "free garden terrace benefits", "a garden terrace benefit", "the garden terrace benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["(garden terrace benefit)", "garden terrace benefit?", "garden terrace benefit:", "garden terrace benefits program provided", "garden\u2013terrace benefit", "a garden terrace benefits", "the garden terrace benefits", "free garden terrace benefits program", "includes garden terrace benefit program", "free garden terrace benefit program", "garden terrace benefit available", "garden terrace benefits available", "employee garden terrace benefits program", "our garden terrace benefit", "with garden terrace benefit", "garden terrace\u2013benefit", "garden terrace benefit for employees", "garden terrace benefits for employees", "garden terrace benefit for all employees", "garden terrace benefit for staff", "garden terrace benefits for staff", "garden terrace benefit for all staff", "garden terrace benefits for all staff", "garden\u2014terrace benefit", "garden terrace\u2014benefit", "garden\u2014terrace benefits", "garden terrace\u2014benefits", "garden\u2013terrace benefits", "garden terrace\u2013benefits", "garden terrace-benefits", "garden-terrace-benefits", "garden terrace-benefits program", "garden-terrace benefits program", "garden terrace benefits for all employees"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("garden terrace benefit.").must).toEqual(onlySql);
  expect(post("garden  terrace benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("event planning").must).toEqual([...onlySql, { skill: "event_planning", level: 2 }]);
  expect(post("facilities management").must).toEqual([...onlySql, { skill: "facilities_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

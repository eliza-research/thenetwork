import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["coat check benefit", "coat check benefit program", "coat check provided benefit", "coat check allowance benefit", "coat check stipend benefit", "coat check coverage benefit", "coat check perk benefit program", "coat check access benefit program", "coat check benefit provided", "employee coat check benefit", "coat check benefit program provided", "coat check benefits", "coat check benefit included", "coat check benefit package", "includes coat check benefit", "free coat check benefit", "coat check benefit-program", "coat-check benefit-program", "coat check benefit plan", "coat check benefit offered", "coat check benefits program", "coat check-benefit", "coat-check benefit", "coat-check-benefit", "coat check-benefit program", "coat check benefits package", "employee coat check benefits", "coat check benefits included", "coat-check benefits", "coat check benefits plan", "coat check benefits offered", "includes coat check benefits", "free coat check benefits", "a coat check benefit", "the coat check benefit", "(coat check benefit)", "coat check benefit?", "coat check benefit:", "coat check benefits program provided", "coat\u2013check benefit", "a coat check benefits", "the coat check benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["free coat check benefits program", "includes coat check benefit program", "free coat check benefit program", "coat check benefit available", "coat check benefits available", "employee coat check benefits program", "our coat check benefit", "with coat check benefit", "coat check\u2013benefit", "coat check benefit for employees", "coat check benefits for employees", "coat check benefit for all employees", "coat check benefits for all employees", "coat check benefit for staff", "coat check benefits for staff", "coat check benefit for all staff", "coat check benefits for all staff", "coat\u2014check benefit", "coat check\u2014benefit", "coat\u2014check benefits", "coat check\u2014benefits", "coat\u2013check benefits", "coat check\u2013benefits", "coat check-benefits", "coat-check-benefits", "coat check-benefits program", "coat-check benefits program", "coat-check benefit program", "coat-check benefit plan", "coat-check benefits plan", "coat check benefit programs", "coat check benefits programs", "coat check benefits-program", "coat\u2013check benefit program", "coat\u2014check benefit program", "a coat check benefit program", "the coat check benefit program", "a coat check benefits program", "coat\u2013check\u2013benefit", "coat\u2013check\u2013benefits", "coat\u2014check\u2014benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("coat check benefit.").must).toEqual(onlySql);
  expect(post("coat  check benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("event planning").must).toEqual([...onlySql, { skill: "event_planning", level: 2 }]);
  expect(post("facilities management").must).toEqual([...onlySql, { skill: "facilities_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

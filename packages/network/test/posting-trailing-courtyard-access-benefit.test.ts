import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["courtyard access benefit", "courtyard access benefit program", "courtyard access provided benefit", "courtyard access allowance benefit", "courtyard access stipend benefit", "courtyard access coverage benefit", "courtyard access perk benefit program", "courtyard access access benefit program", "courtyard access benefit provided", "employee courtyard access benefit", "courtyard access benefits", "courtyard access benefit included", "courtyard access benefit package", "includes courtyard access benefit", "free courtyard access benefit", "courtyard access benefit-program", "courtyard-access benefit-program", "courtyard access benefit plan", "courtyard access benefit offered", "courtyard access benefits program", "courtyard access-benefit", "courtyard-access benefit", "courtyard-access-benefit", "courtyard access-benefit program", "courtyard access benefits package", "employee courtyard access benefits", "courtyard access benefits included", "courtyard-access benefits", "courtyard access benefits plan", "courtyard access benefits offered", "includes courtyard access benefits", "free courtyard access benefits", "a courtyard access benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["the courtyard access benefit", "(courtyard access benefit)", "courtyard access benefit?", "courtyard access benefit:", "courtyard\u2013access benefit", "a courtyard access benefits", "the courtyard access benefits", "free courtyard access benefits program", "free courtyard access benefit program", "courtyard access benefit available", "courtyard access benefits available", "our courtyard access benefit", "with courtyard access benefit", "courtyard access\u2013benefit", "courtyard access benefit for employees", "courtyard access benefits for employees", "courtyard access benefit for staff", "courtyard access benefits for staff", "courtyard access benefit for all staff", "courtyard access benefits for all staff", "courtyard\u2014access benefit", "courtyard access\u2014benefit", "courtyard\u2014access benefits", "courtyard access\u2014benefits", "courtyard\u2013access benefits", "courtyard access\u2013benefits", "courtyard access-benefits", "courtyard-access-benefits", "courtyard access-benefits program", "courtyard-access benefits program", "courtyard access benefit for all employees", "courtyard access benefits for all employees"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("courtyard access benefit.").must).toEqual(onlySql);
  expect(post("courtyard  access benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("event planning").must).toEqual([...onlySql, { skill: "event_planning", level: 2 }]);
  expect(post("facilities management").must).toEqual([...onlySql, { skill: "facilities_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

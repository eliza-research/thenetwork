import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["atrium access benefit", "atrium access benefit program", "atrium access provided benefit", "atrium access allowance benefit", "atrium access stipend benefit", "atrium access coverage benefit", "atrium access perk benefit program", "atrium access access benefit program", "atrium access benefit provided", "employee atrium access benefit", "atrium access benefit program provided", "atrium access benefits", "atrium access benefit included", "atrium access benefit package", "includes atrium access benefit", "free atrium access benefit", "atrium access benefit-program", "atrium-access benefit-program", "atrium access benefit plan", "atrium access benefit offered", "atrium access benefits program", "atrium access-benefit", "atrium-access benefit", "atrium-access-benefit", "atrium access-benefit program", "atrium access benefits package", "employee atrium access benefits", "atrium access benefits included", "atrium-access benefits", "atrium access benefits plan", "atrium access benefits offered", "includes atrium access benefits", "free atrium access benefits", "a atrium access benefit", "the atrium access benefit", "(atrium access benefit)", "atrium access benefit?", "atrium access benefit:", "atrium access benefits program provided", "atrium\u2013access benefit", "a atrium access benefits", "the atrium access benefits", "free atrium access benefits program", "includes atrium access benefit program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["free atrium access benefit program", "atrium access benefit available", "atrium access benefits available", "employee atrium access benefits program", "our atrium access benefit", "with atrium access benefit", "atrium access\u2013benefit", "atrium access benefit for employees", "atrium access benefits for employees", "atrium access benefit for all employees", "atrium access benefits for all employees", "atrium access benefit for staff", "atrium access benefits for staff", "atrium access benefit for all staff", "atrium access benefits for all staff", "atrium\u2014access benefit", "atrium access\u2014benefit", "atrium\u2014access benefits", "atrium access\u2014benefits", "atrium\u2013access benefits", "atrium access\u2013benefits", "atrium access-benefits", "atrium-access-benefits", "atrium access-benefits program", "atrium-access benefits program", "atrium-access benefit program", "atrium-access benefit plan", "atrium-access benefits plan", "atrium access benefit programs", "atrium access benefits programs", "atrium access benefits-program", "atrium\u2013access benefit program", "atrium\u2014access benefit program", "a atrium access benefit program", "the atrium access benefit program", "a atrium access benefits program", "atrium\u2013access\u2013benefit", "atrium\u2013access\u2013benefits", "atrium\u2014access\u2014benefit", "atrium access benefit for team", "atrium access benefits for team", "atrium access benefit for the team", "atrium access benefits for the team"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("atrium access benefit.").must).toEqual(onlySql);
  expect(post("atrium  access benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("event planning").must).toEqual([...onlySql, { skill: "event_planning", level: 2 }]);
  expect(post("facilities management").must).toEqual([...onlySql, { skill: "facilities_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

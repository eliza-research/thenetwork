import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["ferry credit benefit", "ferry credit benefit program", "ferry credit provided benefit", "ferry credit allowance benefit", "ferry credit stipend benefit", "ferry credit coverage benefit", "ferry credit perk benefit program", "ferry credit access benefit program", "ferry credit benefit provided", "employee ferry credit benefit", "ferry credit benefit program provided", "ferry credit benefits", "ferry credit benefit included", "ferry credit benefit package", "includes ferry credit benefit", "free ferry credit benefit", "ferry credit benefit-program", "ferry-credit benefit-program", "ferry credit benefit plan", "ferry credit benefit offered", "ferry credit benefits program", "ferry credit-benefit", "ferry-credit benefit", "ferry-credit-benefit", "ferry credit-benefit program", "ferry credit benefits package", "employee ferry credit benefits", "ferry credit benefits included", "ferry-credit benefits", "ferry credit benefits plan", "ferry credit benefits offered", "includes ferry credit benefits", "free ferry credit benefits", "a ferry credit benefit", "the ferry credit benefit", "(ferry credit benefit)", "ferry credit benefit?", "ferry credit benefit:", "ferry credit benefits program provided", "ferry\u2013credit benefit", "a ferry credit benefits", "the ferry credit benefits", "free ferry credit benefits program", "includes ferry credit benefit program", "free ferry credit benefit program", "ferry credit benefit available", "ferry credit benefits available", "employee ferry credit benefits program", "our ferry credit benefit", "with ferry credit benefit", "ferry credit\u2013benefit", "ferry credit benefit for employees"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["ferry credit benefits for employees", "ferry credit benefit for all employees", "ferry credit benefits for all employees", "ferry credit benefit for staff", "ferry credit benefits for staff", "ferry credit benefit for all staff", "ferry credit benefits for all staff", "ferry\u2014credit benefit", "ferry credit\u2014benefit", "ferry\u2014credit benefits", "ferry credit\u2014benefits", "ferry\u2013credit benefits", "ferry credit\u2013benefits", "ferry credit-benefits", "ferry-credit-benefits", "ferry credit-benefits program", "ferry-credit benefits program", "ferry-credit benefit program", "ferry-credit benefit plan", "ferry-credit benefits plan", "ferry credit benefit programs", "ferry credit benefits programs", "ferry credit benefits-program", "ferry\u2013credit benefit program", "ferry\u2014credit benefit program", "a ferry credit benefit program", "the ferry credit benefit program", "a ferry credit benefits program", "ferry\u2013credit\u2013benefit", "ferry\u2013credit\u2013benefits", "ferry\u2014credit\u2014benefit", "ferry credit benefit for team", "ferry credit benefits for team", "ferry credit benefit for the team", "ferry credit benefits for the team", "including ferry credit benefit", "including ferry credit benefits", "includes a ferry credit benefit", "includes the ferry credit benefit", "including a ferry credit benefit", "including the ferry credit benefit", "your ferry credit benefit", "ferry credit benefit packages", "ferry credit benefit plans", "ferry credit benefits packages", "ferry credit benefits plans", "ferry credit benefit for everyone", "ferry credit benefits for everyone", "ferry credit benefit for members", "ferry credit benefit for workers", "ferry\u2014credit\u2014benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("ferry credit benefit.").must).toEqual(onlySql);
  expect(post("ferry  credit benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("fleet management").must).toEqual([...onlySql, { skill: "fleet_management", level: 2 }]);
  expect(post("vehicle maintenance").must).toEqual([...onlySql, { skill: "vehicle_maintenance", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

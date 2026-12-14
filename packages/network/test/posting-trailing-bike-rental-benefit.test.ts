import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["bike rental benefit", "bike rental benefit program", "bike rental provided benefit", "bike rental allowance benefit", "bike rental stipend benefit", "bike rental coverage benefit", "bike rental perk benefit program", "bike rental access benefit program", "bike rental benefit provided", "employee bike rental benefit", "bike rental benefit program provided", "bike rental benefits", "bike rental benefit included", "bike rental benefit package", "includes bike rental benefit", "free bike rental benefit", "bike rental benefit-program", "bike-rental benefit-program", "bike rental benefit plan", "bike rental benefit offered", "bike rental benefits program", "bike rental-benefit", "bike-rental benefit", "bike-rental-benefit", "bike rental-benefit program", "bike rental benefits package", "employee bike rental benefits", "bike rental benefits included", "bike-rental benefits", "bike rental benefits plan", "bike rental benefits offered", "includes bike rental benefits", "free bike rental benefits", "a bike rental benefit", "the bike rental benefit", "(bike rental benefit)", "bike rental benefit?", "bike rental benefit:", "bike rental benefits program provided", "bike\u2013rental benefit", "a bike rental benefits", "the bike rental benefits", "free bike rental benefits program", "includes bike rental benefit program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["free bike rental benefit program", "bike rental benefit available", "bike rental benefits available", "employee bike rental benefits program", "our bike rental benefit", "with bike rental benefit", "bike rental\u2013benefit", "bike rental benefit for employees", "bike rental benefits for employees", "bike rental benefit for all employees", "bike rental benefits for all employees", "bike rental benefit for staff", "bike rental benefits for staff", "bike rental benefit for all staff", "bike rental benefits for all staff", "bike\u2014rental benefit", "bike rental\u2014benefit", "bike\u2014rental benefits", "bike rental\u2014benefits", "bike\u2013rental benefits", "bike rental\u2013benefits", "bike rental-benefits", "bike-rental-benefits", "bike rental-benefits program", "bike-rental benefits program", "bike-rental benefit program", "bike-rental benefit plan", "bike-rental benefits plan", "bike rental benefit programs", "bike rental benefits programs", "bike rental benefits-program", "bike\u2013rental benefit program", "bike\u2014rental benefit program", "a bike rental benefit program", "the bike rental benefit program", "a bike rental benefits program", "bike\u2013rental\u2013benefit", "bike\u2013rental\u2013benefits", "bike\u2014rental\u2014benefit", "bike rental benefit for team", "bike rental benefits for team", "bike rental benefit for the team", "bike rental benefits for the team"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("bike rental benefit.").must).toEqual(onlySql);
  expect(post("bike  rental benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("fleet management").must).toEqual([...onlySql, { skill: "fleet_management", level: 2 }]);
  expect(post("vehicle maintenance").must).toEqual([...onlySql, { skill: "vehicle_maintenance", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

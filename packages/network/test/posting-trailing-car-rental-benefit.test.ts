import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["car rental benefit", "car rental benefit program", "car rental provided benefit", "car rental allowance benefit", "car rental stipend benefit", "car rental coverage benefit", "car rental perk benefit program", "car rental access benefit program", "car rental benefit provided", "employee car rental benefit", "car rental benefit program provided", "car rental benefits", "car rental benefit included", "car rental benefit package", "includes car rental benefit", "free car rental benefit", "car rental benefit-program", "car-rental benefit-program", "car rental benefit plan", "car rental benefit offered", "car rental benefits program", "car rental-benefit", "car-rental benefit", "car-rental-benefit", "car rental-benefit program", "car rental benefits package", "employee car rental benefits", "car rental benefits included", "car-rental benefits", "car rental benefits plan", "car rental benefits offered", "includes car rental benefits", "free car rental benefits", "a car rental benefit", "the car rental benefit", "(car rental benefit)", "car rental benefit?", "car rental benefit:", "car rental benefits program provided", "car\u2013rental benefit", "a car rental benefits", "the car rental benefits", "free car rental benefits program", "includes car rental benefit program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["free car rental benefit program", "car rental benefit available", "car rental benefits available", "employee car rental benefits program", "our car rental benefit", "with car rental benefit", "car rental\u2013benefit", "car rental benefit for employees", "car rental benefits for employees", "car rental benefit for all employees", "car rental benefits for all employees", "car rental benefit for staff", "car rental benefits for staff", "car rental benefit for all staff", "car rental benefits for all staff", "car\u2014rental benefit", "car rental\u2014benefit", "car\u2014rental benefits", "car rental\u2014benefits", "car\u2013rental benefits", "car rental\u2013benefits", "car rental-benefits", "car-rental-benefits", "car rental-benefits program", "car-rental benefits program", "car-rental benefit program", "car-rental benefit plan", "car-rental benefits plan", "car rental benefit programs", "car rental benefits programs", "car rental benefits-program", "car\u2013rental benefit program", "car\u2014rental benefit program", "a car rental benefit program", "the car rental benefit program", "a car rental benefits program", "car\u2013rental\u2013benefit", "car\u2013rental\u2013benefits", "car\u2014rental\u2014benefit", "car rental benefit for team", "car rental benefits for team", "car rental benefit for the team", "car rental benefits for the team"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("car rental benefit.").must).toEqual(onlySql);
  expect(post("car  rental benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("fleet management").must).toEqual([...onlySql, { skill: "fleet_management", level: 2 }]);
  expect(post("vehicle maintenance").must).toEqual([...onlySql, { skill: "vehicle_maintenance", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

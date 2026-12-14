import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["bike room benefit", "bike room benefit program", "bike room provided benefit", "bike room allowance benefit", "bike room stipend benefit", "bike room coverage benefit", "bike room perk benefit program", "bike room access benefit program", "bike room benefit provided", "employee bike room benefit", "bike room benefit program provided", "bike room benefits", "bike room benefit included", "bike room benefit package", "includes bike room benefit", "free bike room benefit", "bike room benefit-program", "bike-room benefit-program", "bike room benefit plan", "bike room benefit offered", "bike room benefits program", "bike room-benefit", "bike-room benefit", "bike-room-benefit", "bike room-benefit program", "bike room benefits package", "employee bike room benefits", "bike room benefits included", "bike-room benefits", "bike room benefits plan", "bike room benefits offered", "includes bike room benefits", "free bike room benefits", "a bike room benefit", "the bike room benefit", "(bike room benefit)", "bike room benefit?", "bike room benefit:", "bike room benefits program provided", "bike\u2013room benefit", "a bike room benefits", "the bike room benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["free bike room benefits program", "includes bike room benefit program", "free bike room benefit program", "bike room benefit available", "bike room benefits available", "employee bike room benefits program", "our bike room benefit", "with bike room benefit", "bike room\u2013benefit", "bike room benefit for employees", "bike room benefits for employees", "bike room benefit for all employees", "bike room benefits for all employees", "bike room benefit for staff", "bike room benefits for staff", "bike room benefit for all staff", "bike room benefits for all staff", "bike\u2014room benefit", "bike room\u2014benefit", "bike\u2014room benefits", "bike room\u2014benefits", "bike\u2013room benefits", "bike room\u2013benefits", "bike room-benefits", "bike-room-benefits", "bike room-benefits program", "bike-room benefits program", "bike-room benefit program", "bike-room benefit plan", "bike-room benefits plan", "bike room benefit programs", "bike room benefits programs", "bike room benefits-program", "bike\u2013room benefit program", "bike\u2014room benefit program", "a bike room benefit program", "the bike room benefit program", "a bike room benefits program", "bike\u2013room\u2013benefit", "bike\u2013room\u2013benefits", "bike\u2014room\u2014benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("bike room benefit.").must).toEqual(onlySql);
  expect(post("bike  room benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("fleet management").must).toEqual([...onlySql, { skill: "fleet_management", level: 2 }]);
  expect(post("vehicle maintenance").must).toEqual([...onlySql, { skill: "vehicle_maintenance", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

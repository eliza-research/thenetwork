import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["metro card benefit", "metro card benefit program", "metro card provided benefit", "metro card allowance benefit", "metro card stipend benefit", "metro card coverage benefit", "metro card perk benefit program", "metro card access benefit program", "metro card benefit provided", "employee metro card benefit", "metro card benefit program provided", "metro card benefits", "metro card benefit included", "metro card benefit package", "includes metro card benefit", "free metro card benefit", "metro card benefit-program", "metro-card benefit-program", "metro card benefit plan", "metro card benefit offered", "metro card benefits program", "metro card-benefit", "metro-card benefit", "metro-card-benefit", "metro card-benefit program", "metro card benefits package", "employee metro card benefits", "metro card benefits included", "metro-card benefits", "metro card benefits plan", "metro card benefits offered", "includes metro card benefits", "free metro card benefits", "a metro card benefit", "metro-card benefit program", "metro-card benefit plan", "metro-card benefits plan", "metro card benefit programs", "metro card benefits programs", "metro card benefits-program", "metro\u2013card benefit program", "metro\u2014card benefit program", "a metro card benefit program", "the metro card benefit program", "a metro card benefits program", "metro\u2013card\u2013benefit", "metro\u2013card\u2013benefits", "metro\u2014card\u2014benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["the metro card benefit", "(metro card benefit)", "metro card benefit?", "metro card benefit:", "metro card benefits program provided", "metro\u2013card benefit", "a metro card benefits", "the metro card benefits", "free metro card benefits program", "includes metro card benefit program", "free metro card benefit program", "metro card benefit available", "metro card benefits available", "employee metro card benefits program", "our metro card benefit", "with metro card benefit", "metro card\u2013benefit", "metro card benefit for employees", "metro card benefits for employees", "metro card benefit for all employees", "metro card benefits for all employees", "metro card benefit for staff", "metro card benefits for staff", "metro card benefit for all staff", "metro card benefits for all staff", "metro\u2014card benefit", "metro card\u2014benefit", "metro\u2014card benefits", "metro card\u2014benefits", "metro\u2013card benefits", "metro card\u2013benefits", "metro card-benefits", "metro-card-benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("metro card benefit.").must).toEqual(onlySql);
  expect(post("metro  card benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("fleet management").must).toEqual([...onlySql, { skill: "fleet_management", level: 2 }]);
  expect(post("vehicle maintenance").must).toEqual([...onlySql, { skill: "vehicle_maintenance", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

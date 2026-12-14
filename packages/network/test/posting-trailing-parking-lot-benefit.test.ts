import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["parking lot benefit", "parking lot benefit program", "parking lot provided benefit", "parking lot allowance benefit", "parking lot stipend benefit", "parking lot coverage benefit", "parking lot perk benefit program", "parking lot access benefit program", "parking lot benefit provided", "employee parking lot benefit", "parking lot benefit program provided", "parking lot benefits", "parking lot benefit included", "parking lot benefit package", "includes parking lot benefit", "free parking lot benefit", "parking lot benefit-program", "parking-lot benefit-program", "parking lot benefit plan", "parking lot benefit offered", "parking lot benefits program", "parking lot-benefit", "parking-lot benefit", "parking-lot-benefit", "parking lot-benefit program", "parking lot benefits package", "employee parking lot benefits", "parking lot benefits included", "parking-lot benefits", "parking lot benefits plan", "parking lot benefits offered", "includes parking lot benefits", "free parking lot benefits", "a parking lot benefit", "the parking lot benefit", "(parking lot benefit)", "parking lot benefit?", "parking lot benefit:", "parking lot benefits program provided", "parking\u2013lot benefit", "a parking lot benefits", "the parking lot benefits", "free parking lot benefits program", "includes parking lot benefit program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["free parking lot benefit program", "parking lot benefit available", "parking lot benefits available", "employee parking lot benefits program", "our parking lot benefit", "with parking lot benefit", "parking lot\u2013benefit", "parking lot benefit for employees", "parking lot benefits for employees", "parking lot benefit for all employees", "parking lot benefits for all employees", "parking lot benefit for staff", "parking lot benefits for staff", "parking lot benefit for all staff", "parking lot benefits for all staff", "parking\u2014lot benefit", "parking lot\u2014benefit", "parking\u2014lot benefits", "parking lot\u2014benefits", "parking\u2013lot benefits", "parking lot\u2013benefits", "parking lot-benefits", "parking-lot-benefits", "parking lot-benefits program", "parking-lot benefits program", "parking-lot benefit program", "parking-lot benefit plan", "parking-lot benefits plan", "parking lot benefit programs", "parking lot benefits programs", "parking lot benefits-program", "parking\u2013lot benefit program", "parking\u2014lot benefit program", "a parking lot benefit program", "the parking lot benefit program", "a parking lot benefits program", "parking\u2013lot\u2013benefit", "parking\u2013lot\u2013benefits", "parking\u2014lot\u2014benefit", "parking lot benefit for team", "parking lot benefits for team", "parking lot benefit for the team", "parking lot benefits for the team"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("parking lot benefit.").must).toEqual(onlySql);
  expect(post("parking  lot benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("fleet management").must).toEqual([...onlySql, { skill: "fleet_management", level: 2 }]);
  expect(post("vehicle maintenance").must).toEqual([...onlySql, { skill: "vehicle_maintenance", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

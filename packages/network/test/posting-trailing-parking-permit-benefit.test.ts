import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["parking permit benefit", "parking permit benefit program", "parking permit provided benefit", "parking permit allowance benefit", "parking permit stipend benefit", "parking permit coverage benefit", "parking permit perk benefit program", "parking permit access benefit program", "parking permit benefit provided", "employee parking permit benefit", "parking permit benefit program provided", "parking permit benefits", "parking permit benefit included", "parking permit benefit package", "includes parking permit benefit", "free parking permit benefit", "parking permit benefit-program", "parking-permit benefit-program", "parking permit benefit plan", "parking permit benefit offered", "parking permit benefits program", "parking permit-benefit", "parking-permit benefit", "parking-permit-benefit", "parking permit-benefit program", "parking permit benefits package", "employee parking permit benefits", "parking permit benefits included", "parking-permit benefits", "parking permit benefits plan", "parking permit benefits offered", "includes parking permit benefits", "free parking permit benefits", "a parking permit benefit", "the parking permit benefit", "(parking permit benefit)", "parking permit benefit?", "parking permit benefit:", "parking permit benefits program provided", "parking\u2013permit benefit", "a parking permit benefits", "the parking permit benefits", "free parking permit benefits program", "includes parking permit benefit program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["free parking permit benefit program", "parking permit benefit available", "parking permit benefits available", "employee parking permit benefits program", "our parking permit benefit", "with parking permit benefit", "parking permit\u2013benefit", "parking permit benefit for employees", "parking permit benefits for employees", "parking permit benefit for all employees", "parking permit benefit for staff", "parking permit benefits for staff", "parking permit benefit for all staff", "parking permit benefits for all staff", "parking\u2014permit benefit", "parking permit\u2014benefit", "parking\u2014permit benefits", "parking permit\u2014benefits", "parking\u2013permit benefits", "parking permit\u2013benefits", "parking permit-benefits", "parking-permit-benefits", "parking permit-benefits program", "parking-permit benefits program", "parking permit benefits for all employees", "parking-permit benefit program", "parking-permit benefit plan", "parking-permit benefits plan", "parking permit benefit programs", "parking permit benefits programs", "parking permit benefits-program", "parking\u2013permit benefit program", "parking\u2014permit benefit program", "a parking permit benefit program", "the parking permit benefit program", "a parking permit benefits program", "parking\u2013permit\u2013benefit", "parking\u2013permit\u2013benefits", "parking\u2014permit\u2014benefit", "parking permit benefit for team", "parking permit benefits for team", "parking permit benefit for the team", "parking permit benefits for the team"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("parking permit benefit.").must).toEqual(onlySql);
  expect(post("parking  permit benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("fleet management").must).toEqual([...onlySql, { skill: "fleet_management", level: 2 }]);
  expect(post("vehicle maintenance").must).toEqual([...onlySql, { skill: "vehicle_maintenance", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

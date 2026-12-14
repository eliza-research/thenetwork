import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["parking space benefit", "parking space benefit program", "parking space provided benefit", "parking space allowance benefit", "parking space stipend benefit", "parking space coverage benefit", "parking space perk benefit program", "parking space access benefit program", "parking space benefit provided", "employee parking space benefit", "parking space benefit program provided", "parking space benefits", "parking space benefit included", "parking space benefit package", "includes parking space benefit", "free parking space benefit", "parking space benefit-program", "parking-space benefit-program", "parking space benefit plan", "parking space benefit offered", "parking space benefits program", "parking space-benefit", "parking-space benefit", "parking-space-benefit", "parking space-benefit program", "parking space benefits package", "employee parking space benefits", "parking space benefits included", "parking-space benefits", "parking space benefits plan", "parking space benefits offered", "includes parking space benefits", "free parking space benefits", "a parking space benefit", "the parking space benefit", "(parking space benefit)", "parking space benefit?", "parking space benefit:", "parking space benefits program provided", "parking\u2013space benefit", "a parking space benefits", "the parking space benefits", "free parking space benefits program", "includes parking space benefit program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["free parking space benefit program", "parking space benefit available", "parking space benefits available", "employee parking space benefits program", "our parking space benefit", "with parking space benefit", "parking space\u2013benefit", "parking space benefit for employees", "parking space benefits for employees", "parking space benefit for all employees", "parking space benefits for all employees", "parking space benefit for staff", "parking space benefits for staff", "parking space benefit for all staff", "parking space benefits for all staff", "parking\u2014space benefit", "parking space\u2014benefit", "parking\u2014space benefits", "parking space\u2014benefits", "parking\u2013space benefits", "parking space\u2013benefits", "parking space-benefits", "parking-space-benefits", "parking space-benefits program", "parking-space benefits program", "parking-space benefit program", "parking-space benefit plan", "parking-space benefits plan", "parking space benefit programs", "parking space benefits programs", "parking space benefits-program", "parking\u2013space benefit program", "parking\u2014space benefit program", "a parking space benefit program", "the parking space benefit program", "a parking space benefits program", "parking\u2013space\u2013benefit", "parking\u2013space\u2013benefits", "parking\u2014space\u2014benefit", "parking space benefit for team", "parking space benefits for team", "parking space benefit for the team", "parking space benefits for the team"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("parking space benefit.").must).toEqual(onlySql);
  expect(post("parking  space benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("fleet management").must).toEqual([...onlySql, { skill: "fleet_management", level: 2 }]);
  expect(post("vehicle maintenance").must).toEqual([...onlySql, { skill: "vehicle_maintenance", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

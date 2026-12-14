import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["scooter rental benefit", "scooter rental benefit program", "scooter rental provided benefit", "scooter rental allowance benefit", "scooter rental stipend benefit", "scooter rental coverage benefit", "scooter rental perk benefit program", "scooter rental access benefit program", "scooter rental benefit provided", "employee scooter rental benefit", "scooter rental benefit program provided", "scooter rental benefits", "scooter rental benefit included", "scooter rental benefit package", "includes scooter rental benefit", "free scooter rental benefit", "scooter rental benefit-program", "scooter-rental benefit-program", "scooter rental benefit plan", "scooter rental benefit offered", "scooter rental benefits program", "scooter rental-benefit", "scooter-rental benefit", "scooter-rental-benefit", "scooter rental-benefit program", "scooter rental benefits package", "employee scooter rental benefits", "scooter rental benefits included", "scooter-rental benefits", "scooter rental benefits plan", "scooter rental benefits offered", "includes scooter rental benefits", "free scooter rental benefits", "a scooter rental benefit", "the scooter rental benefit", "(scooter rental benefit)", "scooter rental benefit?", "scooter rental benefit:", "scooter rental benefits program provided", "scooter\u2013rental benefit", "a scooter rental benefits", "the scooter rental benefits", "free scooter rental benefits program", "includes scooter rental benefit program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["free scooter rental benefit program", "scooter rental benefit available", "scooter rental benefits available", "employee scooter rental benefits program", "our scooter rental benefit", "with scooter rental benefit", "scooter rental\u2013benefit", "scooter rental benefit for employees", "scooter rental benefits for employees", "scooter rental benefit for all employees", "scooter rental benefit for staff", "scooter rental benefits for staff", "scooter rental benefit for all staff", "scooter rental benefits for all staff", "scooter\u2014rental benefit", "scooter rental\u2014benefit", "scooter\u2014rental benefits", "scooter rental\u2014benefits", "scooter\u2013rental benefits", "scooter rental\u2013benefits", "scooter rental-benefits", "scooter-rental-benefits", "scooter rental-benefits program", "scooter-rental benefits program", "scooter rental benefits for all employees", "scooter-rental benefit program", "scooter-rental benefit plan", "scooter-rental benefits plan", "scooter rental benefit programs", "scooter rental benefits programs", "scooter rental benefits-program", "scooter\u2013rental benefit program", "scooter\u2014rental benefit program", "a scooter rental benefit program", "the scooter rental benefit program", "a scooter rental benefits program", "scooter\u2013rental\u2013benefit", "scooter\u2013rental\u2013benefits", "scooter\u2014rental\u2014benefit", "scooter rental benefit for team", "scooter rental benefits for team", "scooter rental benefit for the team", "scooter rental benefits for the team"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("scooter rental benefit.").must).toEqual(onlySql);
  expect(post("scooter  rental benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("fleet management").must).toEqual([...onlySql, { skill: "fleet_management", level: 2 }]);
  expect(post("vehicle maintenance").must).toEqual([...onlySql, { skill: "vehicle_maintenance", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

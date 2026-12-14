import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["truck rental benefit", "truck rental benefit program", "truck rental provided benefit", "truck rental allowance benefit", "truck rental stipend benefit", "truck rental coverage benefit", "truck rental perk benefit program", "truck rental access benefit program", "truck rental benefit provided", "employee truck rental benefit", "truck rental benefit program provided", "truck rental benefits", "truck rental benefit included", "truck rental benefit package", "includes truck rental benefit", "free truck rental benefit", "truck rental benefit-program", "truck-rental benefit-program", "truck rental benefit plan", "truck rental benefit offered", "truck rental benefits program", "truck rental-benefit", "truck-rental benefit", "truck-rental-benefit", "truck rental-benefit program", "truck rental benefits package", "employee truck rental benefits", "truck rental benefits included", "truck-rental benefits", "truck rental benefits plan", "truck rental benefits offered", "includes truck rental benefits", "free truck rental benefits", "a truck rental benefit", "the truck rental benefit", "(truck rental benefit)", "truck rental benefit?", "truck rental benefit:", "truck rental benefits program provided", "truck\u2013rental benefit", "a truck rental benefits", "the truck rental benefits", "free truck rental benefits program", "includes truck rental benefit program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["free truck rental benefit program", "truck rental benefit available", "truck rental benefits available", "employee truck rental benefits program", "our truck rental benefit", "with truck rental benefit", "truck rental\u2013benefit", "truck rental benefit for employees", "truck rental benefits for employees", "truck rental benefit for all employees", "truck rental benefits for all employees", "truck rental benefit for staff", "truck rental benefits for staff", "truck rental benefit for all staff", "truck rental benefits for all staff", "truck\u2014rental benefit", "truck rental\u2014benefit", "truck\u2014rental benefits", "truck rental\u2014benefits", "truck\u2013rental benefits", "truck rental\u2013benefits", "truck rental-benefits", "truck-rental-benefits", "truck rental-benefits program", "truck-rental benefits program", "truck-rental benefit program", "truck-rental benefit plan", "truck-rental benefits plan", "truck rental benefit programs", "truck rental benefits programs", "truck rental benefits-program", "truck\u2013rental benefit program", "truck\u2014rental benefit program", "a truck rental benefit program", "the truck rental benefit program", "a truck rental benefits program", "truck\u2013rental\u2013benefit", "truck\u2013rental\u2013benefits", "truck\u2014rental\u2014benefit", "truck rental benefit for team", "truck rental benefits for team", "truck rental benefit for the team", "truck rental benefits for the team"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("truck rental benefit.").must).toEqual(onlySql);
  expect(post("truck  rental benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("fleet management").must).toEqual([...onlySql, { skill: "fleet_management", level: 2 }]);
  expect(post("vehicle maintenance").must).toEqual([...onlySql, { skill: "vehicle_maintenance", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

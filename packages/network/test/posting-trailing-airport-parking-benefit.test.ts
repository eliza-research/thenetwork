import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["airport parking benefit", "airport parking benefit program", "airport parking provided benefit", "airport parking allowance benefit", "airport parking stipend benefit", "airport parking coverage benefit", "airport parking perk benefit program", "airport parking access benefit program", "airport parking benefit provided", "employee airport parking benefit", "airport parking benefit program provided", "airport parking benefits", "airport parking benefit included", "airport parking benefit package", "includes airport parking benefit", "free airport parking benefit", "airport parking benefit-program", "airport-parking benefit-program", "airport parking benefit plan", "airport parking benefit offered", "airport parking benefits program", "airport parking-benefit", "airport-parking benefit", "airport-parking-benefit", "airport parking-benefit program", "airport parking benefits package", "employee airport parking benefits", "airport parking benefits included", "airport-parking benefits", "airport parking benefits plan", "airport parking benefits offered", "includes airport parking benefits", "airport-parking benefit program", "airport-parking benefit plan", "airport-parking benefits plan", "airport parking benefit programs", "airport parking benefits programs", "airport parking benefits-program", "airport\u2013parking benefit program", "airport\u2014parking benefit program", "a airport parking benefit program", "the airport parking benefit program", "a airport parking benefits program", "airport\u2013parking\u2013benefit", "airport\u2013parking\u2013benefits", "airport\u2014parking\u2014benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["free airport parking benefits", "a airport parking benefit", "the airport parking benefit", "(airport parking benefit)", "airport parking benefit?", "airport parking benefit:", "airport\u2013parking benefit", "a airport parking benefits", "the airport parking benefits", "free airport parking benefits program", "includes airport parking benefit program", "free airport parking benefit program", "airport parking benefit available", "airport parking benefits available", "our airport parking benefit", "with airport parking benefit", "airport parking\u2013benefit", "airport parking benefit for employees", "airport parking benefits for employees", "airport parking benefit for staff", "airport parking benefits for staff", "airport parking benefit for all staff", "airport parking benefits for all staff", "airport\u2014parking benefit", "airport parking\u2014benefit", "airport\u2014parking benefits", "airport parking\u2014benefits", "airport\u2013parking benefits", "airport parking\u2013benefits", "airport parking-benefits", "airport-parking-benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("airport parking benefit.").must).toEqual(onlySql);
  expect(post("airport  parking benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("fleet management").must).toEqual([...onlySql, { skill: "fleet_management", level: 2 }]);
  expect(post("vehicle maintenance").must).toEqual([...onlySql, { skill: "vehicle_maintenance", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

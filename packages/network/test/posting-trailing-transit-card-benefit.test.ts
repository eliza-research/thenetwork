import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["transit card benefit", "transit card benefit program", "transit card provided benefit", "transit card allowance benefit", "transit card stipend benefit", "transit card coverage benefit", "transit card perk benefit program", "transit card access benefit program", "transit card benefit provided", "employee transit card benefit", "transit card benefit program provided", "transit card benefits", "transit card benefit included", "transit card benefit package", "includes transit card benefit", "free transit card benefit", "transit card benefit-program", "transit-card benefit-program", "transit card benefit plan", "transit card benefit offered", "transit card benefits program", "transit card-benefit", "transit-card benefit", "transit-card-benefit", "transit card-benefit program", "transit card benefits package", "employee transit card benefits", "transit card benefits included", "transit-card benefits", "transit card benefits plan", "transit card benefits offered", "includes transit card benefits", "free transit card benefits", "a transit card benefit", "transit-card benefit program", "transit-card benefit plan", "transit-card benefits plan", "transit card benefit programs", "transit card benefits programs", "transit card benefits-program", "transit\u2013card benefit program", "transit\u2014card benefit program", "a transit card benefit program", "the transit card benefit program", "a transit card benefits program", "transit\u2013card\u2013benefit", "transit\u2013card\u2013benefits", "transit\u2014card\u2014benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["the transit card benefit", "(transit card benefit)", "transit card benefit?", "transit card benefit:", "transit card benefits program provided", "transit\u2013card benefit", "a transit card benefits", "the transit card benefits", "free transit card benefits program", "includes transit card benefit program", "free transit card benefit program", "transit card benefit available", "transit card benefits available", "employee transit card benefits program", "our transit card benefit", "with transit card benefit", "transit card\u2013benefit", "transit card benefit for employees", "transit card benefits for employees", "transit card benefit for all employees", "transit card benefits for all employees", "transit card benefit for staff", "transit card benefits for staff", "transit card benefit for all staff", "transit card benefits for all staff", "transit\u2014card benefit", "transit card\u2014benefit", "transit\u2014card benefits", "transit card\u2014benefits", "transit\u2013card benefits", "transit card\u2013benefits", "transit card-benefits", "transit-card-benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("transit card benefit.").must).toEqual(onlySql);
  expect(post("transit  card benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("fleet management").must).toEqual([...onlySql, { skill: "fleet_management", level: 2 }]);
  expect(post("vehicle maintenance").must).toEqual([...onlySql, { skill: "vehicle_maintenance", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

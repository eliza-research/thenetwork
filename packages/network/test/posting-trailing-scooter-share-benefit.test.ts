import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["scooter share benefit", "scooter share benefit program", "scooter share provided benefit", "scooter share allowance benefit", "scooter share stipend benefit", "scooter share coverage benefit", "scooter share perk benefit program", "scooter share access benefit program", "scooter share benefit provided", "employee scooter share benefit", "scooter share benefit program provided", "scooter share benefits", "scooter share benefit included", "scooter share benefit package", "includes scooter share benefit", "free scooter share benefit", "scooter share benefit-program", "scooter-share benefit-program", "scooter share benefit plan", "scooter share benefit offered", "scooter share benefits program", "scooter share-benefit", "scooter-share benefit", "scooter-share-benefit", "scooter share-benefit program", "scooter share benefits package", "employee scooter share benefits", "scooter share benefits included", "scooter-share benefits", "scooter share benefits plan", "scooter share benefits offered", "includes scooter share benefits", "free scooter share benefits", "a scooter share benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["the scooter share benefit", "(scooter share benefit)", "scooter share benefit?", "scooter share benefit:", "scooter share benefits program provided", "scooter\u2013share benefit", "a scooter share benefits", "the scooter share benefits", "free scooter share benefits program", "includes scooter share benefit program", "free scooter share benefit program", "scooter share benefit available", "scooter share benefits available", "employee scooter share benefits program", "our scooter share benefit", "with scooter share benefit", "scooter share\u2013benefit", "scooter share benefit for employees", "scooter share benefits for employees", "scooter share benefit for all employees", "scooter share benefits for all employees", "scooter share benefit for staff", "scooter share benefits for staff", "scooter share benefit for all staff", "scooter share benefits for all staff", "scooter\u2014share benefit", "scooter share\u2014benefit", "scooter\u2014share benefits", "scooter share\u2014benefits", "scooter\u2013share benefits", "scooter share\u2013benefits", "scooter share-benefits", "scooter-share-benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("scooter share benefit.").must).toEqual(onlySql);
  expect(post("scooter  share benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("fleet management").must).toEqual([...onlySql, { skill: "fleet_management", level: 2 }]);
  expect(post("vehicle maintenance").must).toEqual([...onlySql, { skill: "vehicle_maintenance", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["driver service benefit", "driver service benefit program", "driver service provided benefit", "driver service allowance benefit", "driver service stipend benefit", "driver service coverage benefit", "driver service perk benefit program", "driver service access benefit program", "driver service benefit provided", "employee driver service benefit", "driver service benefit program provided", "driver service benefits", "driver service benefit included", "driver service benefit package", "includes driver service benefit", "free driver service benefit", "driver service benefit-program", "driver-service benefit-program", "driver service benefit plan", "driver service benefit offered", "driver service benefits program", "driver service-benefit", "driver-service benefit", "driver-service-benefit", "driver service-benefit program", "driver service benefits package", "employee driver service benefits", "driver service benefits included", "driver-service benefits", "driver service benefits plan", "driver service benefits offered", "includes driver service benefits", "free driver service benefits", "driver-service benefit program", "driver-service benefit plan", "driver-service benefits plan", "driver service benefit programs", "driver service benefits programs", "driver service benefits-program", "driver\u2013service benefit program", "driver\u2014service benefit program", "a driver service benefit program", "the driver service benefit program", "a driver service benefits program", "driver\u2013service\u2013benefit", "driver\u2013service\u2013benefits", "driver\u2014service\u2014benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["a driver service benefit", "the driver service benefit", "(driver service benefit)", "driver service benefit?", "driver service benefit:", "driver service benefits program provided", "driver\u2013service benefit", "a driver service benefits", "the driver service benefits", "free driver service benefits program", "includes driver service benefit program", "free driver service benefit program", "driver service benefit available", "driver service benefits available", "employee driver service benefits program", "our driver service benefit", "with driver service benefit", "driver service\u2013benefit", "driver service benefit for employees", "driver service benefits for employees", "driver service benefit for all employees", "driver service benefit for staff", "driver service benefits for staff", "driver service benefit for all staff", "driver service benefits for all staff", "driver\u2014service benefit", "driver service\u2014benefit", "driver\u2014service benefits", "driver service\u2014benefits", "driver\u2013service benefits", "driver service\u2013benefits", "driver service-benefits", "driver-service-benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("driver service benefit.").must).toEqual(onlySql);
  expect(post("driver  service benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("fleet management").must).toEqual([...onlySql, { skill: "fleet_management", level: 2 }]);
  expect(post("vehicle maintenance").must).toEqual([...onlySql, { skill: "vehicle_maintenance", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["car service benefit", "car service benefit program", "car service provided benefit", "car service allowance benefit", "car service stipend benefit", "car service coverage benefit", "car service perk benefit program", "car service access benefit program", "car service benefit provided", "employee car service benefit", "car service benefit program provided", "car service benefits", "car service benefit included", "car service benefit package", "includes car service benefit", "free car service benefit", "car service benefit-program", "car-service benefit-program", "car service benefit plan", "car service benefit offered", "car service benefits program", "car service-benefit", "car-service benefit", "car-service-benefit", "car service-benefit program", "car service benefits package", "employee car service benefits", "car service benefits included", "car-service benefits", "car service benefits plan", "car service benefits offered", "includes car service benefits", "free car service benefits", "a car service benefit", "car-service benefit program", "car-service benefit plan", "car-service benefits plan", "car service benefit programs", "car service benefits programs", "car service benefits-program", "car\u2013service benefit program", "car\u2014service benefit program", "a car service benefit program", "the car service benefit program", "a car service benefits program", "car\u2013service\u2013benefit", "car\u2013service\u2013benefits", "car\u2014service\u2014benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["the car service benefit", "(car service benefit)", "car service benefit?", "car service benefit:", "car service benefits program provided", "car\u2013service benefit", "a car service benefits", "the car service benefits", "free car service benefits program", "includes car service benefit program", "free car service benefit program", "car service benefit available", "car service benefits available", "employee car service benefits program", "our car service benefit", "with car service benefit", "car service\u2013benefit", "car service benefit for employees", "car service benefits for employees", "car service benefit for all employees", "car service benefits for all employees", "car service benefit for staff", "car service benefits for staff", "car service benefit for all staff", "car service benefits for all staff", "car\u2014service benefit", "car service\u2014benefit", "car\u2014service benefits", "car service\u2014benefits", "car\u2013service benefits", "car service\u2013benefits", "car service-benefits", "car-service-benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("car service benefit.").must).toEqual(onlySql);
  expect(post("car  service benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("fleet management").must).toEqual([...onlySql, { skill: "fleet_management", level: 2 }]);
  expect(post("vehicle maintenance").must).toEqual([...onlySql, { skill: "vehicle_maintenance", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

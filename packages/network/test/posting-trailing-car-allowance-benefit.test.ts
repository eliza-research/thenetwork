import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["car allowance benefit", "car allowance benefit program", "car allowance provided benefit", "car allowance allowance benefit", "car allowance stipend benefit", "car allowance coverage benefit", "car allowance perk benefit program", "car allowance access benefit program", "car allowance benefit provided", "employee car allowance benefit", "car allowance benefit program provided", "car allowance benefits", "car allowance benefit included", "car allowance benefit package", "includes car allowance benefit", "free car allowance benefit", "car allowance benefit-program", "car-allowance benefit-program", "car allowance benefit plan", "car allowance benefit offered", "car allowance benefits program", "car allowance-benefit", "car-allowance benefit", "car-allowance-benefit", "car allowance-benefit program", "car allowance benefits package", "employee car allowance benefits", "car allowance benefits included", "car-allowance benefits", "car allowance benefits plan", "car allowance benefits offered"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["includes car allowance benefits", "free car allowance benefits", "a car allowance benefit", "the car allowance benefit", "(car allowance benefit)", "car allowance benefit?", "car allowance benefit:", "car allowance benefits program provided", "car\u2013allowance benefit", "a car allowance benefits", "the car allowance benefits", "free car allowance benefits program", "includes car allowance benefit program", "free car allowance benefit program", "car allowance benefit available", "car allowance benefits available", "employee car allowance benefits program", "our car allowance benefit", "with car allowance benefit", "car allowance\u2013benefit", "car allowance benefit for employees", "car allowance benefits for employees", "car allowance benefit for all employees", "car allowance benefits for all employees", "car allowance benefit for staff", "car allowance benefits for staff", "car allowance benefit for all staff", "car allowance benefits for all staff", "car\u2014allowance benefit", "car allowance\u2014benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("car allowance benefit.").must).toEqual(onlySql);
  expect(post("car  allowance benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("fleet management").must).toEqual([...onlySql, { skill: "fleet_management", level: 2 }]);
  expect(post("vehicle maintenance").must).toEqual([...onlySql, { skill: "vehicle_maintenance", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

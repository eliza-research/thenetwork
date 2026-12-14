import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["fuel allowance benefit", "fuel allowance benefit program", "fuel allowance provided benefit", "fuel allowance allowance benefit", "fuel allowance stipend benefit", "fuel allowance coverage benefit", "fuel allowance perk benefit program", "fuel allowance access benefit program", "fuel allowance benefit provided", "employee fuel allowance benefit", "fuel allowance benefit program provided", "fuel allowance benefits", "fuel allowance benefit included", "fuel allowance benefit package", "includes fuel allowance benefit", "free fuel allowance benefit", "fuel allowance benefit-program", "fuel-allowance benefit-program", "fuel allowance benefit plan", "fuel allowance benefit offered", "fuel allowance benefits program", "fuel allowance-benefit", "fuel-allowance benefit", "fuel-allowance-benefit", "fuel allowance-benefit program", "fuel allowance benefits package", "employee fuel allowance benefits", "fuel allowance benefits included", "fuel-allowance benefits", "fuel allowance benefits plan"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["fuel allowance benefits offered", "includes fuel allowance benefits", "free fuel allowance benefits", "a fuel allowance benefit", "the fuel allowance benefit", "(fuel allowance benefit)", "fuel allowance benefit?", "fuel allowance benefit:", "fuel allowance benefits program provided", "fuel\u2013allowance benefit", "a fuel allowance benefits", "the fuel allowance benefits", "free fuel allowance benefits program", "includes fuel allowance benefit program", "free fuel allowance benefit program", "fuel allowance benefit available", "fuel allowance benefits available", "employee fuel allowance benefits program", "our fuel allowance benefit", "with fuel allowance benefit", "fuel allowance\u2013benefit", "fuel allowance benefit for employees", "fuel allowance benefits for employees", "fuel allowance benefit for all employees", "fuel allowance benefit for staff", "fuel allowance benefits for staff", "fuel allowance benefit for all staff", "fuel allowance benefits for all staff", "fuel\u2014allowance benefit", "fuel allowance\u2014benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("fuel allowance benefit.").must).toEqual(onlySql);
  expect(post("fuel  allowance benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("fleet management").must).toEqual([...onlySql, { skill: "fleet_management", level: 2 }]);
  expect(post("vehicle maintenance").must).toEqual([...onlySql, { skill: "vehicle_maintenance", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

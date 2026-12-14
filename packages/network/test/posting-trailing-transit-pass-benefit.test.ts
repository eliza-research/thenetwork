import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["transit pass benefit", "transit pass benefit program", "transit pass provided benefit", "transit pass allowance benefit", "transit pass stipend benefit", "transit pass coverage benefit", "transit pass perk benefit program", "transit pass access benefit program", "transit pass benefit provided", "employee transit pass benefit", "transit pass benefit program provided", "transit pass benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["transit pass benefit included", "transit-pass benefit", "transit-pass benefit program", "transit pass benefit package", "includes transit pass benefit", "free transit pass benefit", "transit pass benefit-program", "transit-pass benefit-program", "transit pass-benefit", "transit-pass-benefit", "transit pass-benefit program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("transit pass benefit.").must).toEqual(onlySql);
  expect(post("transit  pass benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("fleet management").must).toEqual([...onlySql, { skill: "fleet_management", level: 2 }]);
  expect(post("vehicle maintenance").must).toEqual([...onlySql, { skill: "vehicle_maintenance", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

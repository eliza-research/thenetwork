import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["vehicle allowance benefit", "vehicle allowance benefit program", "vehicle allowance provided benefit", "vehicle allowance allowance benefit", "vehicle allowance stipend benefit", "vehicle allowance coverage benefit", "vehicle allowance perk benefit program", "vehicle allowance access benefit program", "vehicle allowance benefit provided", "employee vehicle allowance benefit", "vehicle allowance benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["vehicle allowance benefit included", "vehicle-allowance benefit", "vehicle-allowance benefit program", "vehicle allowance benefit package", "includes vehicle allowance benefit", "free vehicle allowance benefit", "vehicle allowance benefit-program", "vehicle-allowance benefit-program", "vehicle allowance-benefit", "vehicle-allowance-benefit", "vehicle allowance-benefit program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("vehicle allowance benefit.").must).toEqual(onlySql);
  expect(post("vehicle  allowance benefit").must).toEqual(onlySql);
});

test("review follow-up variants", () => {
  for (const tail of ["vehicle allowance benefit plan", "vehicle allowance benefit offered", "vehicle allowance benefits program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("adjacent real skills survive", () => {
  expect(post("fleet management").must).toEqual([...onlySql, { skill: "fleet_management", level: 2 }]);
  expect(post("vehicle maintenance").must).toEqual([...onlySql, { skill: "vehicle_maintenance", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

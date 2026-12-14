import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["scooter parking benefit", "scooter parking benefit program", "scooter parking provided benefit", "scooter parking allowance benefit", "scooter parking stipend benefit", "scooter parking coverage benefit", "scooter parking perk benefit program", "scooter parking access benefit program", "scooter parking benefit provided", "employee scooter parking benefit", "scooter parking benefit program provided", "scooter parking benefits", "scooter parking benefit included"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["scooter-parking benefit", "scooter-parking benefit program", "scooter parking benefit package", "includes scooter parking benefit", "free scooter parking benefit", "scooter parking benefit-program", "scooter-parking benefit-program", "scooter parking-benefit", "scooter-parking-benefit", "scooter parking-benefit program", "scooter parking benefit plan", "scooter parking benefit offered", "scooter parking benefits program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("scooter parking benefit.").must).toEqual(onlySql);
  expect(post("scooter  parking benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("fleet management").must).toEqual([...onlySql, { skill: "fleet_management", level: 2 }]);
  expect(post("vehicle maintenance").must).toEqual([...onlySql, { skill: "vehicle_maintenance", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["charging station benefit", "charging station benefit program", "charging station provided benefit", "charging station allowance benefit", "charging station stipend benefit", "charging station coverage benefit", "charging station perk benefit program", "charging station access benefit program", "charging station benefit provided", "employee charging station benefit", "charging station benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["charging station benefit included", "charging-station benefit", "charging-station benefit program", "charging station benefit package", "includes charging station benefit", "free charging station benefit", "charging station benefit-program", "charging-station benefit-program", "charging station-benefit", "charging-station-benefit", "charging station-benefit program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("charging station benefit.").must).toEqual(onlySql);
  expect(post("charging  station benefit").must).toEqual(onlySql);
});

test("review follow-up variants", () => {
  for (const tail of ["charging station benefit plan", "charging station benefit offered", "charging station benefits program", "ev charging station benefit", "ev charging station benefit program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("adjacent real skills survive", () => {
  expect(post("fleet management").must).toEqual([...onlySql, { skill: "fleet_management", level: 2 }]);
  expect(post("vehicle maintenance").must).toEqual([...onlySql, { skill: "vehicle_maintenance", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

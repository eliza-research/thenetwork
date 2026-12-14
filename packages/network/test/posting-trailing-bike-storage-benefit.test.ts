import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["bike storage benefit", "bike storage benefit program", "bike storage provided benefit", "bike storage allowance benefit", "bike storage stipend benefit", "bike storage coverage benefit", "bike storage perk benefit program", "bike storage access benefit program", "bike storage benefit provided", "employee bike storage benefit", "bike storage benefit program provided", "bike storage benefits", "bike storage benefit included"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["bike-storage benefit", "bike-storage benefit program", "bike storage benefit package", "includes bike storage benefit", "free bike storage benefit", "bike storage benefit-program", "bike-storage benefit-program", "bike storage-benefit", "bike-storage-benefit", "bike storage-benefit program", "bike storage benefit plan", "bike storage benefit offered", "bike storage benefits program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("bike storage benefit.").must).toEqual(onlySql);
  expect(post("bike  storage benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("fleet management").must).toEqual([...onlySql, { skill: "fleet_management", level: 2 }]);
  expect(post("vehicle maintenance").must).toEqual([...onlySql, { skill: "vehicle_maintenance", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["fuel card benefit", "fuel card benefit program", "fuel card provided benefit", "fuel card allowance benefit", "fuel card stipend benefit", "fuel card coverage benefit", "fuel card perk benefit program", "fuel card access benefit program", "fuel card benefit provided", "employee fuel card benefit", "fuel card benefit program provided", "fuel card benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["fuel card benefit included", "fuel-card benefit", "fuel-card benefit program", "fuel card benefit package", "includes fuel card benefit", "free fuel card benefit", "fuel card benefit-program", "fuel-card benefit-program", "fuel card-benefit", "fuel-card-benefit", "fuel card-benefit program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("fuel card benefit.").must).toEqual(onlySql);
  expect(post("fuel  card benefit").must).toEqual(onlySql);
});

test("review follow-up variants", () => {
  for (const tail of ["fuel card benefit plan", "fuel card benefit offered", "fuel card benefits program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("adjacent real skills survive", () => {
  expect(post("fleet management").must).toEqual([...onlySql, { skill: "fleet_management", level: 2 }]);
  expect(post("vehicle maintenance").must).toEqual([...onlySql, { skill: "vehicle_maintenance", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["shuttle service benefit", "shuttle service benefit program", "shuttle service provided benefit", "shuttle service allowance benefit", "shuttle service stipend benefit", "shuttle service coverage benefit", "shuttle service perk benefit program", "shuttle service access benefit program", "shuttle service benefit provided", "employee shuttle service benefit", "shuttle service benefit program provided", "shuttle service benefits", "shuttle service benefit included"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["shuttle-service benefit", "shuttle-service benefit program", "shuttle service benefit package", "includes shuttle service benefit", "free shuttle service benefit", "shuttle service benefit-program", "shuttle-service benefit-program", "shuttle service-benefit", "shuttle-service-benefit", "shuttle service-benefit program", "shuttle service benefit plan", "shuttle service benefit offered", "shuttle service benefits program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("shuttle service benefit.").must).toEqual(onlySql);
  expect(post("shuttle  service benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("fleet management").must).toEqual([...onlySql, { skill: "fleet_management", level: 2 }]);
  expect(post("vehicle maintenance").must).toEqual([...onlySql, { skill: "vehicle_maintenance", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

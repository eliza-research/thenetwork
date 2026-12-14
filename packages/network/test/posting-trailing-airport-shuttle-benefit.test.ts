import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["airport shuttle benefit", "airport shuttle benefit program", "airport shuttle provided benefit", "airport shuttle allowance benefit", "airport shuttle stipend benefit", "airport shuttle coverage benefit", "airport shuttle perk benefit program", "airport shuttle access benefit program", "airport shuttle benefit provided", "employee airport shuttle benefit", "airport shuttle benefit program provided", "airport shuttle benefits", "airport shuttle benefit included"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["airport-shuttle benefit", "airport-shuttle benefit program", "airport shuttle benefit package", "includes airport shuttle benefit", "free airport shuttle benefit", "airport shuttle benefit-program", "airport-shuttle benefit-program", "airport shuttle-benefit", "airport-shuttle-benefit", "airport shuttle-benefit program", "airport shuttle benefit plan", "airport shuttle benefit offered", "airport shuttle benefits program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("airport shuttle benefit.").must).toEqual(onlySql);
  expect(post("airport  shuttle benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("fleet management").must).toEqual([...onlySql, { skill: "fleet_management", level: 2 }]);
  expect(post("vehicle maintenance").must).toEqual([...onlySql, { skill: "vehicle_maintenance", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

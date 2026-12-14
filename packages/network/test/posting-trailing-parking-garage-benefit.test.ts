import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["parking garage benefit", "parking garage benefit program", "parking garage provided benefit", "parking garage allowance benefit", "parking garage stipend benefit", "parking garage coverage benefit", "parking garage perk benefit program", "parking garage access benefit program", "parking garage benefit provided", "employee parking garage benefit", "parking garage benefit program provided", "parking garage benefits", "parking garage benefit included"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["parking-garage benefit", "parking-garage benefit program", "parking garage benefit package", "includes parking garage benefit", "free parking garage benefit", "parking garage benefit-program", "parking-garage benefit-program", "parking garage-benefit", "parking-garage-benefit", "parking garage-benefit program", "parking garage benefit plan", "parking garage benefit offered", "parking garage benefits program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("parking garage benefit.").must).toEqual(onlySql);
  expect(post("parking  garage benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("fleet management").must).toEqual([...onlySql, { skill: "fleet_management", level: 2 }]);
  expect(post("vehicle maintenance").must).toEqual([...onlySql, { skill: "vehicle_maintenance", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

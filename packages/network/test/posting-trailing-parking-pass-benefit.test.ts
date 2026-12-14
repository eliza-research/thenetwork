import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["parking pass benefit", "parking pass benefit program", "parking pass provided benefit", "parking pass allowance benefit", "parking pass stipend benefit", "parking pass coverage benefit", "parking pass perk benefit program", "parking pass access benefit program", "parking pass benefit provided", "employee parking pass benefit", "parking pass benefit program provided", "parking pass benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["parking pass benefit included", "parking-pass benefit", "parking-pass benefit program", "parking pass benefit package", "includes parking pass benefit", "free parking pass benefit", "parking pass benefit-program", "parking-pass benefit-program", "parking pass-benefit", "parking-pass-benefit", "parking pass-benefit program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("parking pass benefit.").must).toEqual(onlySql);
  expect(post("parking  pass benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("fleet management").must).toEqual([...onlySql, { skill: "fleet_management", level: 2 }]);
  expect(post("vehicle maintenance").must).toEqual([...onlySql, { skill: "vehicle_maintenance", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

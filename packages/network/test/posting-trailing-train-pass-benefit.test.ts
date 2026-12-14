import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["train pass benefit", "train pass benefit program", "train pass provided benefit", "train pass allowance benefit", "train pass stipend benefit", "train pass coverage benefit", "train pass perk benefit program", "train pass access benefit program", "train pass benefit provided", "employee train pass benefit", "train pass benefit program provided", "train pass benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["train pass benefit included", "train-pass benefit", "train-pass benefit program", "train pass benefit package", "includes train pass benefit", "free train pass benefit", "train pass benefit-program", "train-pass benefit-program", "train pass-benefit", "train-pass-benefit", "train pass-benefit program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("train pass benefit.").must).toEqual(onlySql);
  expect(post("train  pass benefit").must).toEqual(onlySql);
});

test("review follow-up variants", () => {
  for (const tail of ["train pass benefit plan", "train pass benefit offered", "train pass benefits program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("adjacent real skills survive", () => {
  expect(post("fleet management").must).toEqual([...onlySql, { skill: "fleet_management", level: 2 }]);
  expect(post("vehicle maintenance").must).toEqual([...onlySql, { skill: "vehicle_maintenance", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

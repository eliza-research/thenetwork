import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["internet service benefit", "internet service benefit program", "internet service provided benefit", "internet service allowance benefit", "internet service stipend benefit", "internet service coverage benefit", "internet service perk benefit program", "internet service access benefit program", "internet service benefit provided", "employee internet service benefit", "internet service benefits", "internet service benefit included", "internet-service benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["internet-service benefit program", "internet service benefit package", "includes internet service benefit", "free internet service benefit", "internet service benefit-program", "internet-service benefit-program", "internet service-benefit", "internet-service-benefit", "internet service-benefit program", "internet service benefit plan", "internet service benefit offered", "internet service benefits program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("internet service benefit.").must).toEqual(onlySql);
  expect(post("internet  service benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("device management").must).toEqual([...onlySql, { skill: "device_management", level: 2 }]);
  expect(post("inventory management").must).toEqual([...onlySql, { skill: "inventory_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["broadband service benefit", "broadband service benefit program", "broadband service provided benefit", "broadband service allowance benefit", "broadband service stipend benefit", "broadband service coverage benefit", "broadband service perk benefit program", "broadband service access benefit program", "broadband service benefit provided", "employee broadband service benefit", "broadband service benefits", "broadband service benefit included", "broadband-service benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["broadband-service benefit program", "broadband service benefit package", "includes broadband service benefit", "free broadband service benefit", "broadband service benefit-program", "broadband-service benefit-program", "broadband service-benefit", "broadband-service-benefit", "broadband service-benefit program", "broadband service benefit plan", "broadband service benefit offered", "broadband service benefits program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("broadband service benefit.").must).toEqual(onlySql);
  expect(post("broadband  service benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("device management").must).toEqual([...onlySql, { skill: "device_management", level: 2 }]);
  expect(post("inventory management").must).toEqual([...onlySql, { skill: "inventory_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

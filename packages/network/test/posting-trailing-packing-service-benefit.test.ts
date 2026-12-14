import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["packing service benefit", "packing service benefit program", "packing service provided benefit", "packing service allowance benefit", "packing service stipend benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["packing service coverage benefit", "packing service perk benefit program", "packing service access benefit program", "packing service benefit provided", "employee packing service benefit", "packing service benefit program provided", "packing service benefits", "packing service benefit included", "packing-service benefit", "packing-service benefit program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation still filters", () => {
  expect(post("packing service benefit.").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("relocation coordination").must).toEqual([...onlySql, { skill: "relocation_coordination", level: 2 }]);
  expect(post("inventory management").must).toEqual([...onlySql, { skill: "inventory_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

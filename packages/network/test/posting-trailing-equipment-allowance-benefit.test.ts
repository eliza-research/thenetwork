import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["equipment allowance benefit", "equipment allowance benefit program", "equipment allowance provided benefit", "equipment allowance allowance benefit", "equipment allowance stipend benefit", "equipment allowance coverage benefit", "equipment allowance perk benefit program", "equipment allowance benefit provided", "employee equipment allowance benefit", "equipment allowance benefits", "equipment allowance benefit included", "equipment-allowance benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["equipment-allowance benefit program", "equipment allowance benefit package", "includes equipment allowance benefit", "free equipment allowance benefit", "equipment allowance benefit-program", "equipment-allowance benefit-program", "equipment allowance-benefit", "equipment-allowance-benefit", "equipment allowance-benefit program", "equipment allowance benefit plan", "equipment allowance benefit offered", "equipment allowance benefits program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("equipment allowance benefit.").must).toEqual(onlySql);
  expect(post("equipment  allowance benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("device management").must).toEqual([...onlySql, { skill: "device_management", level: 2 }]);
  expect(post("inventory management").must).toEqual([...onlySql, { skill: "inventory_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

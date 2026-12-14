import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["equipment budget benefit", "equipment budget benefit program", "equipment budget provided benefit", "equipment budget allowance benefit", "equipment budget stipend benefit", "equipment budget coverage benefit", "equipment budget perk benefit program", "equipment budget access benefit program", "equipment budget benefit provided", "employee equipment budget benefit", "equipment budget benefits", "equipment budget benefit included", "equipment budget benefit package", "includes equipment budget benefit", "free equipment budget benefit", "equipment budget benefit-program", "equipment-budget benefit-program", "equipment budget benefit plan", "equipment budget benefit offered", "equipment budget benefits program", "equipment budget-benefit", "equipment-budget benefit", "equipment-budget-benefit", "equipment budget-benefit program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["equipment budget benefits package", "employee equipment budget benefits", "equipment budget benefits included", "equipment-budget benefits", "equipment budget benefits plan", "equipment budget benefits offered", "includes equipment budget benefits", "free equipment budget benefits", "a equipment budget benefit", "the equipment budget benefit", "(equipment budget benefit)", "equipment budget benefit?", "equipment budget benefit:", "equipment\u2013budget benefit", "a equipment budget benefits", "the equipment budget benefits", "free equipment budget benefits program", "free equipment budget benefit program", "equipment budget benefit available", "equipment budget benefits available", "our equipment budget benefit", "with equipment budget benefit", "equipment budget\u2013benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("equipment budget benefit.").must).toEqual(onlySql);
  expect(post("equipment  budget benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("device management").must).toEqual([...onlySql, { skill: "device_management", level: 2 }]);
  expect(post("inventory management").must).toEqual([...onlySql, { skill: "inventory_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

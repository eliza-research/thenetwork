import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["equipment stipend benefit", "equipment stipend benefit program", "equipment stipend provided benefit", "equipment stipend allowance benefit", "equipment stipend stipend benefit", "equipment stipend coverage benefit", "equipment stipend perk benefit program", "equipment stipend access benefit program", "equipment stipend benefit provided", "employee equipment stipend benefit", "equipment stipend benefits", "equipment stipend benefit included", "equipment stipend benefit package", "includes equipment stipend benefit", "free equipment stipend benefit", "equipment stipend benefit-program", "equipment-stipend benefit-program", "equipment stipend benefit plan", "equipment stipend benefit offered", "equipment stipend benefits program", "equipment stipend-benefit", "equipment-stipend benefit", "equipment-stipend-benefit", "equipment stipend-benefit program", "equipment stipend benefits package", "employee equipment stipend benefits", "equipment stipend benefits included", "equipment-stipend benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["equipment stipend benefits plan", "equipment stipend benefits offered", "includes equipment stipend benefits", "free equipment stipend benefits", "a equipment stipend benefit", "the equipment stipend benefit", "(equipment stipend benefit)", "equipment stipend benefit?", "equipment stipend benefit:", "equipment\u2013stipend benefit", "a equipment stipend benefits", "the equipment stipend benefits", "free equipment stipend benefits program", "free equipment stipend benefit program", "equipment stipend benefit available", "equipment stipend benefits available", "our equipment stipend benefit", "with equipment stipend benefit", "equipment stipend\u2013benefit", "equipment stipend benefit for employees", "equipment stipend benefits for employees", "equipment stipend benefit for staff", "equipment stipend benefits for staff", "equipment stipend benefit for all staff", "equipment stipend benefits for all staff", "equipment\u2014stipend benefit", "equipment stipend\u2014benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("equipment stipend benefit.").must).toEqual(onlySql);
  expect(post("equipment  stipend benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("device management").must).toEqual([...onlySql, { skill: "device_management", level: 2 }]);
  expect(post("inventory management").must).toEqual([...onlySql, { skill: "inventory_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

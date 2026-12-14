import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["ergonomic mouse benefit", "ergonomic mouse benefit program", "ergonomic mouse provided benefit", "ergonomic mouse allowance benefit", "ergonomic mouse stipend benefit", "ergonomic mouse coverage benefit", "ergonomic mouse perk benefit program", "ergonomic mouse access benefit program", "ergonomic mouse benefit provided", "employee ergonomic mouse benefit", "ergonomic mouse benefit program provided", "ergonomic mouse benefits", "ergonomic mouse benefit included", "ergonomic mouse benefit package", "includes ergonomic mouse benefit", "free ergonomic mouse benefit", "ergonomic mouse benefit-program", "ergonomic-mouse benefit-program", "ergonomic mouse benefit plan", "ergonomic mouse benefit offered", "ergonomic mouse benefits program", "ergonomic mouse-benefit", "ergonomic-mouse benefit", "ergonomic-mouse-benefit", "ergonomic mouse-benefit program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["ergonomic mouse benefits package", "employee ergonomic mouse benefits", "ergonomic mouse benefits included", "ergonomic-mouse benefits", "ergonomic mouse benefits plan", "ergonomic mouse benefits offered", "includes ergonomic mouse benefits", "free ergonomic mouse benefits", "a ergonomic mouse benefit", "the ergonomic mouse benefit", "(ergonomic mouse benefit)", "ergonomic mouse benefit?", "ergonomic mouse benefit:", "ergonomic\u2013mouse benefit", "a ergonomic mouse benefits", "the ergonomic mouse benefits", "free ergonomic mouse benefits program", "includes ergonomic mouse benefit program", "free ergonomic mouse benefit program", "ergonomic mouse benefit available", "ergonomic mouse benefits available", "our ergonomic mouse benefit", "with ergonomic mouse benefit", "ergonomic mouse\u2013benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("ergonomic mouse benefit.").must).toEqual(onlySql);
  expect(post("ergonomic  mouse benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("device management").must).toEqual([...onlySql, { skill: "device_management", level: 2 }]);
  expect(post("inventory management").must).toEqual([...onlySql, { skill: "inventory_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

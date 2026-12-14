import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["dual monitors benefit", "dual monitors benefit program", "dual monitors provided benefit", "dual monitors allowance benefit", "dual monitors stipend benefit", "dual monitors coverage benefit", "dual monitors perk benefit program", "dual monitors access benefit program", "dual monitors benefit provided", "employee dual monitors benefit", "dual monitors benefit program provided", "dual monitors benefits", "dual monitors benefit included", "dual monitors benefit package", "includes dual monitors benefit", "free dual monitors benefit", "dual monitors benefit-program", "dual-monitors benefit-program", "dual monitors benefit plan", "dual monitors benefit offered", "dual monitors benefits program", "dual monitors-benefit", "dual-monitors benefit", "dual-monitors-benefit", "dual monitors-benefit program", "dual monitors benefits package"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["employee dual monitors benefits", "dual monitors benefits included", "dual-monitors benefits", "dual monitors benefits plan", "dual monitors benefits offered", "includes dual monitors benefits", "free dual monitors benefits", "a dual monitors benefit", "the dual monitors benefit", "(dual monitors benefit)", "dual monitors benefit?", "dual monitors benefit:", "dual monitors benefits program provided", "dual\u2013monitors benefit", "a dual monitors benefits", "the dual monitors benefits", "free dual monitors benefits program", "includes dual monitors benefit program", "free dual monitors benefit program", "dual monitors benefit available", "dual monitors benefits available", "employee dual monitors benefits program", "our dual monitors benefit", "with dual monitors benefit", "dual monitors\u2013benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("dual monitors benefit.").must).toEqual(onlySql);
  expect(post("dual  monitors benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("device management").must).toEqual([...onlySql, { skill: "device_management", level: 2 }]);
  expect(post("inventory management").must).toEqual([...onlySql, { skill: "inventory_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

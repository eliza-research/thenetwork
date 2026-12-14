import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["design software benefit", "design software benefit program", "design software provided benefit", "design software allowance benefit", "design software stipend benefit", "design software coverage benefit", "design software perk benefit program", "design software access benefit program", "design software benefit provided", "employee design software benefit", "design software benefit program provided", "design software benefits", "design software benefit included"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["design-software benefit", "design-software benefit program", "design software benefit package", "includes design software benefit", "free design software benefit", "design software benefit-program", "design-software benefit-program", "design software-benefit", "design-software-benefit", "design software-benefit program", "design software benefit plan", "design software benefit offered", "design software benefits program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("design software benefit.").must).toEqual(onlySql);
  expect(post("design  software benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("device management").must).toEqual([...onlySql, { skill: "device_management", level: 2 }]);
  expect(post("inventory management").must).toEqual([...onlySql, { skill: "inventory_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["work phone benefit", "work phone benefit program", "work phone provided benefit", "work phone allowance benefit", "work phone stipend benefit", "work phone coverage benefit", "work phone perk benefit program", "work phone access benefit program", "work phone benefit provided", "employee work phone benefit", "work phone benefit program provided", "work phone benefits", "work phone benefit included", "work-phone benefit", "work-phone benefit program", "work phone benefit package", "includes work phone benefit", "free work phone benefit", "work phone benefit-program", "work-phone benefit-program", "work phone-benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["work-phone-benefit", "work phone-benefit program", "work phone benefit plan", "work phone benefit offered", "work phone benefits program", "work phone benefits package", "employee work phone benefits", "work phone benefits included", "work-phone benefits", "work phone benefits plan", "work phone benefits offered", "includes work phone benefits", "free work phone benefits", "a work phone benefit", "the work phone benefit", "(work phone benefit)", "work phone benefit?", "work phone benefit:", "work phone benefits program provided", "work\u2013phone benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("work phone benefit.").must).toEqual(onlySql);
  expect(post("work  phone benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("device management").must).toEqual([...onlySql, { skill: "device_management", level: 2 }]);
  expect(post("inventory management").must).toEqual([...onlySql, { skill: "inventory_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

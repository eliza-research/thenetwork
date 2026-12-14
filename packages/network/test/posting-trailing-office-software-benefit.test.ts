import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["office software benefit", "office software benefit program", "office software provided benefit", "office software allowance benefit", "office software stipend benefit", "office software coverage benefit", "office software perk benefit program", "office software access benefit program", "office software benefit provided", "employee office software benefit", "office software benefit program provided", "office software benefits", "office software benefit included"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["office-software benefit", "office-software benefit program", "office software benefit package", "includes office software benefit", "free office software benefit", "office software benefit-program", "office-software benefit-program", "office software-benefit", "office-software-benefit", "office software-benefit program", "office software benefit plan", "office software benefit offered", "office software benefits program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("office software benefit.").must).toEqual(onlySql);
  expect(post("office  software benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("device management").must).toEqual([...onlySql, { skill: "device_management", level: 2 }]);
  expect(post("inventory management").must).toEqual([...onlySql, { skill: "inventory_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

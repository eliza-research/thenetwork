import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["smartwatch benefit", "smartwatch benefit program", "smartwatch provided benefit", "smartwatch allowance benefit", "smartwatch stipend benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["smartwatch coverage benefit", "smartwatch perk benefit program", "smartwatch access benefit program", "smartwatch benefit provided", "employee smartwatch benefit", "smartwatch benefit program provided", "smartwatch benefits", "smartwatch benefit included", "smartwatch-benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation still filters", () => {
  expect(post("smartwatch benefit.").must).toEqual(onlySql);
});

test("review follow-up variants", () => {
  for (const tail of ["smartwatch benefit-program", "smartwatch-benefit program", "smartwatch benefit package", "includes smartwatch benefit", "free smartwatch benefit", "smartwatch  benefit", "smartwatch\tbenefit", "smartwatch\u00a0benefit", "smartwatch  benefit  program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
  expect(post("hardware  support").must).toEqual([...onlySql, { skill: "hardware_support", level: 2 }]);
});

test("adjacent real skills survive", () => {
  expect(post("hardware support").must).toEqual([...onlySql, { skill: "hardware_support", level: 2 }]);
  expect(post("fitness coaching").must).toEqual([...onlySql, { skill: "fitness_coaching", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

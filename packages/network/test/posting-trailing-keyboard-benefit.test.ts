import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["keyboard benefit", "keyboard benefit program", "keyboard provided benefit", "keyboard allowance benefit", "keyboard stipend benefit", "keyboard coverage benefit", "keyboard perk benefit program", "keyboard access benefit program", "keyboard benefit provided", "employee keyboard benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["keyboard benefit program provided", "keyboard benefits", "keyboard benefit included", "keyboard-benefit", "keyboard benefit package", "includes keyboard benefit", "free keyboard benefit", "keyboard benefit-program", "keyboard-benefit program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("keyboard benefit.").must).toEqual(onlySql);
  expect(post("keyboard  benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("hardware support").must).toEqual([...onlySql, { skill: "hardware_support", level: 2 }]);
  expect(post("it support").must).toEqual([...onlySql, { skill: "it_support", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["office allowance benefit", "office allowance benefit program", "office allowance provided benefit", "office allowance allowance benefit", "office allowance stipend benefit", "office allowance coverage benefit", "office allowance perk benefit program", "office allowance access benefit program", "office allowance benefit provided", "employee office allowance benefit", "office allowance benefits", "office allowance benefit included", "office-allowance benefit", "office-allowance benefit program", "office allowance benefit package", "includes office allowance benefit", "free office allowance benefit", "office allowance benefit-program", "office-allowance benefit-program", "office allowance-benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["office-allowance-benefit", "office allowance-benefit program", "office allowance benefit plan", "office allowance benefit offered", "office allowance benefits program", "office allowance benefits package", "employee office allowance benefits", "office allowance benefits included", "office-allowance benefits", "office allowance benefits plan", "office allowance benefits offered", "includes office allowance benefits", "free office allowance benefits", "a office allowance benefit", "the office allowance benefit", "(office allowance benefit)", "office allowance benefit?", "office allowance benefit:", "office\u2013allowance benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("office allowance benefit.").must).toEqual(onlySql);
  expect(post("office  allowance benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("device management").must).toEqual([...onlySql, { skill: "device_management", level: 2 }]);
  expect(post("inventory management").must).toEqual([...onlySql, { skill: "inventory_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

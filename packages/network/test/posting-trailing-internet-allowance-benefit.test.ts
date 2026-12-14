import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["internet allowance benefit", "internet allowance benefit program", "internet allowance provided benefit", "internet allowance allowance benefit", "internet allowance stipend benefit", "internet allowance coverage benefit", "internet allowance perk benefit program", "internet allowance benefit provided", "employee internet allowance benefit", "internet allowance benefits", "internet allowance benefit included", "internet-allowance benefit", "internet-allowance benefit program", "internet allowance benefit package", "includes internet allowance benefit", "free internet allowance benefit", "internet allowance benefit-program", "internet-allowance benefit-program", "internet allowance-benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["internet-allowance-benefit", "internet allowance-benefit program", "internet allowance benefit plan", "internet allowance benefit offered", "internet allowance benefits program", "internet allowance benefits package", "employee internet allowance benefits", "internet allowance benefits included", "internet-allowance benefits", "internet allowance benefits plan", "internet allowance benefits offered", "includes internet allowance benefits", "free internet allowance benefits", "a internet allowance benefit", "the internet allowance benefit", "(internet allowance benefit)", "internet allowance benefit?", "internet allowance benefit:", "internet\u2013allowance benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("internet allowance benefit.").must).toEqual(onlySql);
  expect(post("internet  allowance benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("device management").must).toEqual([...onlySql, { skill: "device_management", level: 2 }]);
  expect(post("inventory management").must).toEqual([...onlySql, { skill: "inventory_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

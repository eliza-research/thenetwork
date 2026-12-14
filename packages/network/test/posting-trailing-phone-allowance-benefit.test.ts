import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["phone allowance benefit", "phone allowance benefit program", "phone allowance provided benefit", "phone allowance allowance benefit", "phone allowance stipend benefit", "phone allowance coverage benefit", "phone allowance perk benefit program", "phone allowance access benefit program", "phone allowance benefit provided", "employee phone allowance benefit", "phone allowance benefit program provided", "phone allowance benefits", "phone allowance benefit included", "phone-allowance benefit", "phone-allowance benefit program", "phone allowance benefit package", "includes phone allowance benefit", "free phone allowance benefit", "phone allowance benefit-program", "phone-allowance benefit-program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["phone allowance-benefit", "phone-allowance-benefit", "phone allowance-benefit program", "phone allowance benefit plan", "phone allowance benefit offered", "phone allowance benefits program", "phone allowance benefits package", "employee phone allowance benefits", "phone allowance benefits included", "phone-allowance benefits", "phone allowance benefits plan", "phone allowance benefits offered", "includes phone allowance benefits", "free phone allowance benefits", "a phone allowance benefit", "the phone allowance benefit", "(phone allowance benefit)", "phone allowance benefit?", "phone allowance benefit:", "phone\u2013allowance benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("phone allowance benefit.").must).toEqual(onlySql);
  expect(post("phone  allowance benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("device management").must).toEqual([...onlySql, { skill: "device_management", level: 2 }]);
  expect(post("inventory management").must).toEqual([...onlySql, { skill: "inventory_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

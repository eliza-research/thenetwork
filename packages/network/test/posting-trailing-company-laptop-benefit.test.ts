import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["company laptop benefit", "company laptop benefit program", "company laptop provided benefit", "company laptop allowance benefit", "company laptop stipend benefit", "company laptop coverage benefit", "company laptop perk benefit program", "company laptop access benefit program", "company laptop benefit provided", "employee company laptop benefit", "company laptop benefit program provided", "company laptop benefits", "company laptop benefit included", "company-laptop benefit", "company-laptop benefit program", "company laptop benefit package", "includes company laptop benefit", "free company laptop benefit", "company laptop benefit-program", "company-laptop benefit-program", "company laptop-benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["company-laptop-benefit", "company laptop-benefit program", "company laptop benefit plan", "company laptop benefit offered", "company laptop benefits program", "company laptop benefits package", "employee company laptop benefits", "company laptop benefits included", "company-laptop benefits", "company laptop benefits plan", "company laptop benefits offered", "includes company laptop benefits", "free company laptop benefits", "a company laptop benefit", "the company laptop benefit", "(company laptop benefit)", "company laptop benefit?", "company laptop benefit:", "company laptop benefits program provided", "company\u2013laptop benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("company laptop benefit.").must).toEqual(onlySql);
  expect(post("company  laptop benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("device management").must).toEqual([...onlySql, { skill: "device_management", level: 2 }]);
  expect(post("inventory management").must).toEqual([...onlySql, { skill: "inventory_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

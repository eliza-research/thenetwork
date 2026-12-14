import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["company phone benefit", "company phone benefit program", "company phone provided benefit", "company phone allowance benefit", "company phone stipend benefit", "company phone coverage benefit", "company phone perk benefit program", "company phone access benefit program", "company phone benefit provided", "employee company phone benefit", "company phone benefit program provided", "company phone benefits", "company phone benefit included", "company-phone benefit", "company-phone benefit program", "company phone benefit package", "includes company phone benefit", "free company phone benefit", "company phone benefit-program", "company-phone benefit-program", "company phone-benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["company-phone-benefit", "company phone-benefit program", "company phone benefit plan", "company phone benefit offered", "company phone benefits program", "company phone benefits package", "employee company phone benefits", "company phone benefits included", "company-phone benefits", "company phone benefits plan", "company phone benefits offered", "includes company phone benefits", "free company phone benefits", "a company phone benefit", "the company phone benefit", "(company phone benefit)", "company phone benefit?", "company phone benefit:", "company phone benefits program provided", "company\u2013phone benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("company phone benefit.").must).toEqual(onlySql);
  expect(post("company  phone benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("device management").must).toEqual([...onlySql, { skill: "device_management", level: 2 }]);
  expect(post("inventory management").must).toEqual([...onlySql, { skill: "inventory_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

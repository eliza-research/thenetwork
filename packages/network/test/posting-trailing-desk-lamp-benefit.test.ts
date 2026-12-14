import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["desk lamp benefit", "desk lamp benefit program", "desk lamp provided benefit", "desk lamp allowance benefit", "desk lamp stipend benefit", "desk lamp coverage benefit", "desk lamp perk benefit program", "desk lamp access benefit program", "desk lamp benefit provided", "employee desk lamp benefit", "desk lamp benefit program provided", "desk lamp benefits", "desk lamp benefit included", "desk lamp benefit package", "includes desk lamp benefit", "free desk lamp benefit", "desk lamp benefit-program", "desk-lamp benefit-program", "desk lamp benefit plan", "desk lamp benefit offered", "desk lamp benefits program", "desk lamp-benefit", "desk-lamp benefit", "desk-lamp-benefit", "desk lamp-benefit program", "desk lamp benefits package"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["employee desk lamp benefits", "desk lamp benefits included", "desk-lamp benefits", "desk lamp benefits plan", "desk lamp benefits offered", "includes desk lamp benefits", "free desk lamp benefits", "a desk lamp benefit", "the desk lamp benefit", "(desk lamp benefit)", "desk lamp benefit?", "desk lamp benefit:", "desk lamp benefits program provided", "desk\u2013lamp benefit", "a desk lamp benefits", "the desk lamp benefits", "free desk lamp benefits program", "includes desk lamp benefit program", "free desk lamp benefit program", "desk lamp benefit available", "desk lamp benefits available", "employee desk lamp benefits program", "our desk lamp benefit", "with desk lamp benefit", "desk lamp\u2013benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("desk lamp benefit.").must).toEqual(onlySql);
  expect(post("desk  lamp benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("device management").must).toEqual([...onlySql, { skill: "device_management", level: 2 }]);
  expect(post("inventory management").must).toEqual([...onlySql, { skill: "inventory_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

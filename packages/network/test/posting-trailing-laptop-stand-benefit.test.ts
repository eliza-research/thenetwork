import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["laptop stand benefit", "laptop stand benefit program", "laptop stand provided benefit", "laptop stand allowance benefit", "laptop stand stipend benefit", "laptop stand coverage benefit", "laptop stand perk benefit program", "laptop stand access benefit program", "laptop stand benefit provided", "employee laptop stand benefit", "laptop stand benefit program provided", "laptop stand benefits", "laptop stand benefit included", "laptop stand benefit package", "includes laptop stand benefit", "free laptop stand benefit", "laptop stand benefit-program", "laptop-stand benefit-program", "laptop stand benefit plan", "laptop stand benefit offered", "laptop stand benefits program", "laptop stand-benefit", "laptop-stand benefit", "laptop-stand-benefit", "laptop stand-benefit program", "laptop stand benefits package", "employee laptop stand benefits", "laptop stand benefits included", "laptop-stand benefits", "laptop stand benefits plan", "laptop stand benefits offered", "includes laptop stand benefits", "free laptop stand benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["a laptop stand benefit", "the laptop stand benefit", "(laptop stand benefit)", "laptop stand benefit?", "laptop stand benefit:", "laptop stand benefits program provided", "laptop\u2013stand benefit", "a laptop stand benefits", "the laptop stand benefits", "free laptop stand benefits program", "includes laptop stand benefit program", "free laptop stand benefit program", "laptop stand benefit available", "laptop stand benefits available", "employee laptop stand benefits program", "our laptop stand benefit", "with laptop stand benefit", "laptop stand\u2013benefit", "laptop stand benefit for employees", "laptop stand benefits for employees", "laptop stand benefit for all employees", "laptop stand benefits for all employees", "laptop stand benefit for staff", "laptop stand benefits for staff", "laptop stand benefit for all staff", "laptop stand benefits for all staff", "laptop\u2014stand benefit", "laptop stand\u2014benefit", "laptop\u2014stand benefits", "laptop stand\u2014benefits", "laptop\u2013stand benefits", "laptop stand\u2013benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("laptop stand benefit.").must).toEqual(onlySql);
  expect(post("laptop  stand benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("device management").must).toEqual([...onlySql, { skill: "device_management", level: 2 }]);
  expect(post("inventory management").must).toEqual([...onlySql, { skill: "inventory_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

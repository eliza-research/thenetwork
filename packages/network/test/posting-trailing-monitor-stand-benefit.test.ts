import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["monitor stand benefit", "monitor stand benefit program", "monitor stand provided benefit", "monitor stand allowance benefit", "monitor stand stipend benefit", "monitor stand coverage benefit", "monitor stand perk benefit program", "monitor stand access benefit program", "monitor stand benefit provided", "employee monitor stand benefit", "monitor stand benefit program provided", "monitor stand benefits", "monitor stand benefit included", "monitor stand benefit package", "includes monitor stand benefit", "free monitor stand benefit", "monitor stand benefit-program", "monitor-stand benefit-program", "monitor stand benefit plan", "monitor stand benefit offered", "monitor stand benefits program", "monitor stand-benefit", "monitor-stand benefit", "monitor-stand-benefit", "monitor stand-benefit program", "monitor stand benefits package", "employee monitor stand benefits", "monitor stand benefits included", "monitor-stand benefits", "monitor stand benefits plan", "monitor stand benefits offered", "includes monitor stand benefits", "free monitor stand benefits", "a monitor stand benefit", "the monitor stand benefit", "monitor-stand benefit program", "monitor-stand benefit plan", "monitor-stand benefits plan", "monitor stand benefit programs", "monitor stand benefits programs", "monitor stand benefits-program", "monitor\u2013stand benefit program", "monitor\u2014stand benefit program", "a monitor stand benefit program", "the monitor stand benefit program", "a monitor stand benefits program", "monitor\u2013stand\u2013benefit", "monitor\u2013stand\u2013benefits", "monitor\u2014stand\u2014benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["(monitor stand benefit)", "monitor stand benefit?", "monitor stand benefit:", "monitor stand benefits program provided", "monitor\u2013stand benefit", "a monitor stand benefits", "the monitor stand benefits", "free monitor stand benefits program", "includes monitor stand benefit program", "free monitor stand benefit program", "monitor stand benefit available", "monitor stand benefits available", "employee monitor stand benefits program", "our monitor stand benefit", "with monitor stand benefit", "monitor stand\u2013benefit", "monitor stand benefit for employees", "monitor stand benefits for employees", "monitor stand benefit for all employees", "monitor stand benefits for all employees", "monitor stand benefit for staff", "monitor stand benefits for staff", "monitor stand benefit for all staff", "monitor stand benefits for all staff", "monitor\u2014stand benefit", "monitor stand\u2014benefit", "monitor\u2014stand benefits", "monitor stand\u2014benefits", "monitor\u2013stand benefits", "monitor stand\u2013benefits", "monitor stand-benefits", "monitor-stand-benefits", "monitor stand-benefits program", "monitor-stand benefits program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("monitor stand benefit.").must).toEqual(onlySql);
  expect(post("monitor  stand benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("device management").must).toEqual([...onlySql, { skill: "device_management", level: 2 }]);
  expect(post("inventory management").must).toEqual([...onlySql, { skill: "inventory_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["wireless mouse benefit", "wireless mouse benefit program", "wireless mouse provided benefit", "wireless mouse allowance benefit", "wireless mouse stipend benefit", "wireless mouse coverage benefit", "wireless mouse perk benefit program", "wireless mouse access benefit program", "wireless mouse benefit provided", "employee wireless mouse benefit", "wireless mouse benefit program provided", "wireless mouse benefits", "wireless mouse benefit included", "wireless mouse benefit package", "includes wireless mouse benefit", "free wireless mouse benefit", "wireless mouse benefit-program", "wireless-mouse benefit-program", "wireless mouse benefit plan", "wireless mouse benefit offered", "wireless mouse benefits program", "wireless mouse-benefit", "wireless-mouse benefit", "wireless-mouse-benefit", "wireless mouse-benefit program", "wireless mouse benefits package", "employee wireless mouse benefits", "wireless mouse benefits included", "wireless-mouse benefits", "wireless mouse benefits plan", "wireless mouse benefits offered", "includes wireless mouse benefits", "free wireless mouse benefits", "a wireless mouse benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["the wireless mouse benefit", "(wireless mouse benefit)", "wireless mouse benefit?", "wireless mouse benefit:", "wireless mouse benefits program provided", "wireless\u2013mouse benefit", "a wireless mouse benefits", "the wireless mouse benefits", "free wireless mouse benefits program", "includes wireless mouse benefit program", "free wireless mouse benefit program", "wireless mouse benefit available", "wireless mouse benefits available", "employee wireless mouse benefits program", "our wireless mouse benefit", "with wireless mouse benefit", "wireless mouse\u2013benefit", "wireless mouse benefit for employees", "wireless mouse benefits for employees", "wireless mouse benefit for all employees", "wireless mouse benefit for staff", "wireless mouse benefits for staff", "wireless mouse benefit for all staff", "wireless mouse benefits for all staff", "wireless\u2014mouse benefit", "wireless mouse\u2014benefit", "wireless\u2014mouse benefits", "wireless mouse\u2014benefits", "wireless\u2013mouse benefits", "wireless mouse\u2013benefits", "wireless mouse-benefits", "wireless-mouse-benefits", "wireless mouse-benefits program", "wireless-mouse benefits program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("wireless mouse benefit.").must).toEqual(onlySql);
  expect(post("wireless  mouse benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("device management").must).toEqual([...onlySql, { skill: "device_management", level: 2 }]);
  expect(post("inventory management").must).toEqual([...onlySql, { skill: "inventory_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

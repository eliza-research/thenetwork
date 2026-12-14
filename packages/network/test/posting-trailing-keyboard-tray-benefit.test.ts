import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["keyboard tray benefit", "keyboard tray benefit program", "keyboard tray provided benefit", "keyboard tray allowance benefit", "keyboard tray stipend benefit", "keyboard tray coverage benefit", "keyboard tray perk benefit program", "keyboard tray access benefit program", "keyboard tray benefit provided", "employee keyboard tray benefit", "keyboard tray benefit program provided", "keyboard tray benefits", "keyboard tray benefit included", "keyboard tray benefit package", "includes keyboard tray benefit", "free keyboard tray benefit", "keyboard tray benefit-program", "keyboard-tray benefit-program", "keyboard tray benefit plan", "keyboard tray benefit offered", "keyboard tray benefits program", "keyboard tray-benefit", "keyboard-tray benefit", "keyboard-tray-benefit", "keyboard tray-benefit program", "keyboard tray benefits package", "employee keyboard tray benefits", "keyboard tray benefits included", "keyboard-tray benefits", "keyboard tray benefits plan", "keyboard tray benefits offered", "includes keyboard tray benefits", "free keyboard tray benefits", "a keyboard tray benefit", "the keyboard tray benefit", "keyboard-tray benefit program", "keyboard-tray benefit plan", "keyboard-tray benefits plan", "keyboard tray benefit programs", "keyboard tray benefits programs", "keyboard tray benefits-program", "keyboard\u2013tray benefit program", "keyboard\u2014tray benefit program", "a keyboard tray benefit program", "the keyboard tray benefit program", "a keyboard tray benefits program", "keyboard\u2013tray\u2013benefit", "keyboard\u2013tray\u2013benefits", "keyboard\u2014tray\u2014benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["(keyboard tray benefit)", "keyboard tray benefit?", "keyboard tray benefit:", "keyboard tray benefits program provided", "keyboard\u2013tray benefit", "a keyboard tray benefits", "the keyboard tray benefits", "free keyboard tray benefits program", "includes keyboard tray benefit program", "free keyboard tray benefit program", "keyboard tray benefit available", "keyboard tray benefits available", "employee keyboard tray benefits program", "our keyboard tray benefit", "with keyboard tray benefit", "keyboard tray\u2013benefit", "keyboard tray benefit for employees", "keyboard tray benefits for employees", "keyboard tray benefit for all employees", "keyboard tray benefits for all employees", "keyboard tray benefit for staff", "keyboard tray benefits for staff", "keyboard tray benefit for all staff", "keyboard tray benefits for all staff", "keyboard\u2014tray benefit", "keyboard tray\u2014benefit", "keyboard\u2014tray benefits", "keyboard tray\u2014benefits", "keyboard\u2013tray benefits", "keyboard tray\u2013benefits", "keyboard tray-benefits", "keyboard-tray-benefits", "keyboard tray-benefits program", "keyboard-tray benefits program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("keyboard tray benefit.").must).toEqual(onlySql);
  expect(post("keyboard  tray benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("device management").must).toEqual([...onlySql, { skill: "device_management", level: 2 }]);
  expect(post("inventory management").must).toEqual([...onlySql, { skill: "inventory_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

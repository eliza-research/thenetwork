import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["usb hub benefit", "usb hub benefit program", "usb hub provided benefit", "usb hub allowance benefit", "usb hub stipend benefit", "usb hub coverage benefit", "usb hub perk benefit program", "usb hub access benefit program", "usb hub benefit provided", "employee usb hub benefit", "usb hub benefit program provided", "usb hub benefits", "usb hub benefit included", "usb hub benefit package", "includes usb hub benefit", "free usb hub benefit", "usb hub benefit-program", "usb-hub benefit-program", "usb hub benefit plan", "usb hub benefit offered", "usb hub benefits program", "usb hub-benefit", "usb-hub benefit", "usb-hub-benefit", "usb hub-benefit program", "usb hub benefits package", "employee usb hub benefits", "usb hub benefits included", "usb-hub benefits", "usb hub benefits plan", "usb hub benefits offered", "includes usb hub benefits", "free usb hub benefits", "a usb hub benefit", "the usb hub benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["(usb hub benefit)", "usb hub benefit?", "usb hub benefit:", "usb hub benefits program provided", "usb\u2013hub benefit", "a usb hub benefits", "the usb hub benefits", "free usb hub benefits program", "includes usb hub benefit program", "free usb hub benefit program", "usb hub benefit available", "usb hub benefits available", "employee usb hub benefits program", "our usb hub benefit", "with usb hub benefit", "usb hub\u2013benefit", "usb hub benefit for employees", "usb hub benefits for employees", "usb hub benefit for all employees", "usb hub benefits for all employees", "usb hub benefit for staff", "usb hub benefits for staff", "usb hub benefit for all staff", "usb hub benefits for all staff", "usb\u2014hub benefit", "usb hub\u2014benefit", "usb\u2014hub benefits", "usb hub\u2014benefits", "usb\u2013hub benefits", "usb hub\u2013benefits", "usb hub-benefits", "usb-hub-benefits", "usb hub-benefits program", "usb-hub benefits program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("usb hub benefit.").must).toEqual(onlySql);
  expect(post("usb  hub benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("device management").must).toEqual([...onlySql, { skill: "device_management", level: 2 }]);
  expect(post("inventory management").must).toEqual([...onlySql, { skill: "inventory_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

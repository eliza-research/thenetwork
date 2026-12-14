import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["cable management benefit", "cable management benefit program", "cable management provided benefit", "cable management allowance benefit", "cable management stipend benefit", "cable management coverage benefit", "cable management perk benefit program", "cable management access benefit program", "cable management benefit provided", "employee cable management benefit", "cable management benefits", "cable management benefit included", "cable management benefit package", "includes cable management benefit", "free cable management benefit", "cable management benefit-program", "cable-management benefit-program", "cable management benefit plan", "cable management benefit offered", "cable management benefits program", "cable management-benefit", "cable-management benefit", "cable-management-benefit", "cable management-benefit program", "cable management benefits package", "employee cable management benefits", "cable management benefits included", "cable-management benefits", "cable management benefits plan", "cable management benefits offered", "includes cable management benefits", "free cable management benefits", "cable-management benefit program", "cable-management benefit plan", "cable-management benefits plan", "cable management benefit programs", "cable management benefits programs", "cable management benefits-program", "cable\u2013management benefit program", "cable\u2014management benefit program", "a cable management benefit program", "the cable management benefit program", "a cable management benefits program", "cable\u2013management\u2013benefit", "cable\u2013management\u2013benefits", "cable\u2014management\u2014benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["a cable management benefit", "the cable management benefit", "(cable management benefit)", "cable management benefit?", "cable management benefit:", "cable\u2013management benefit", "a cable management benefits", "the cable management benefits", "free cable management benefits program", "free cable management benefit program", "cable management benefit available", "cable management benefits available", "our cable management benefit", "with cable management benefit", "cable management\u2013benefit", "cable management benefit for employees", "cable management benefits for employees", "cable management benefit for staff", "cable management benefits for staff", "cable management benefit for all staff", "cable management benefits for all staff", "cable\u2014management benefit", "cable management\u2014benefit", "cable\u2014management benefits", "cable management\u2014benefits", "cable\u2013management benefits", "cable management\u2013benefits", "cable management-benefits", "cable-management-benefits", "cable management-benefits program", "cable-management benefits program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("cable management benefit.").must).toEqual(onlySql);
  expect(post("cable  management benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("device management").must).toEqual([...onlySql, { skill: "device_management", level: 2 }]);
  expect(post("inventory management").must).toEqual([...onlySql, { skill: "inventory_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

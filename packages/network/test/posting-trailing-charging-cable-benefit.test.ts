import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["charging cable benefit", "charging cable benefit program", "charging cable provided benefit", "charging cable allowance benefit", "charging cable stipend benefit", "charging cable coverage benefit", "charging cable perk benefit program", "charging cable access benefit program", "charging cable benefit provided", "employee charging cable benefit", "charging cable benefit program provided", "charging cable benefits", "charging cable benefit included", "charging cable benefit package", "includes charging cable benefit", "free charging cable benefit", "charging cable benefit-program", "charging-cable benefit-program", "charging cable benefit plan", "charging cable benefit offered", "charging cable benefits program", "charging cable-benefit", "charging-cable benefit", "charging-cable-benefit", "charging cable-benefit program", "charging cable benefits package", "employee charging cable benefits", "charging cable benefits included", "charging-cable benefits", "charging cable benefits plan", "charging cable benefits offered", "includes charging cable benefits", "free charging cable benefits", "a charging cable benefit", "charging cable benefits for all employees"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["the charging cable benefit", "(charging cable benefit)", "charging cable benefit?", "charging cable benefit:", "charging cable benefits program provided", "charging\u2013cable benefit", "a charging cable benefits", "the charging cable benefits", "free charging cable benefits program", "includes charging cable benefit program", "free charging cable benefit program", "charging cable benefit available", "charging cable benefits available", "employee charging cable benefits program", "our charging cable benefit", "with charging cable benefit", "charging cable\u2013benefit", "charging cable benefit for employees", "charging cable benefits for employees", "charging cable benefit for all employees", "charging cable benefit for staff", "charging cable benefits for staff", "charging cable benefit for all staff", "charging cable benefits for all staff", "charging\u2014cable benefit", "charging cable\u2014benefit", "charging\u2014cable benefits", "charging cable\u2014benefits", "charging\u2013cable benefits", "charging cable\u2013benefits", "charging cable-benefits", "charging-cable-benefits", "charging cable-benefits program", "charging-cable benefits program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("charging cable benefit.").must).toEqual(onlySql);
  expect(post("charging  cable benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("device management").must).toEqual([...onlySql, { skill: "device_management", level: 2 }]);
  expect(post("inventory management").must).toEqual([...onlySql, { skill: "inventory_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

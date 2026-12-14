import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["phone charger benefit", "phone charger benefit program", "phone charger provided benefit", "phone charger allowance benefit", "phone charger stipend benefit", "phone charger coverage benefit", "phone charger perk benefit program", "phone charger access benefit program", "phone charger benefit provided", "employee phone charger benefit", "phone charger benefit program provided", "phone charger benefits", "phone charger benefit included", "phone charger benefit package", "includes phone charger benefit", "free phone charger benefit", "phone charger benefit-program", "phone-charger benefit-program", "phone charger benefit plan", "phone charger benefit offered", "phone charger benefits program", "phone charger-benefit", "phone-charger benefit", "phone-charger-benefit", "phone charger-benefit program", "phone charger benefits package", "employee phone charger benefits", "phone charger benefits included", "phone-charger benefits", "phone charger benefits plan", "phone charger benefits offered", "includes phone charger benefits", "free phone charger benefits", "a phone charger benefit", "the phone charger benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["(phone charger benefit)", "phone charger benefit?", "phone charger benefit:", "phone charger benefits program provided", "phone\u2013charger benefit", "a phone charger benefits", "the phone charger benefits", "free phone charger benefits program", "includes phone charger benefit program", "free phone charger benefit program", "phone charger benefit available", "phone charger benefits available", "employee phone charger benefits program", "our phone charger benefit", "with phone charger benefit", "phone charger\u2013benefit", "phone charger benefit for employees", "phone charger benefits for employees", "phone charger benefit for all employees", "phone charger benefits for all employees", "phone charger benefit for staff", "phone charger benefits for staff", "phone charger benefit for all staff", "phone charger benefits for all staff", "phone\u2014charger benefit", "phone charger\u2014benefit", "phone\u2014charger benefits", "phone charger\u2014benefits", "phone\u2013charger benefits", "phone charger\u2013benefits", "phone charger-benefits", "phone-charger-benefits", "phone charger-benefits program", "phone-charger benefits program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("phone charger benefit.").must).toEqual(onlySql);
  expect(post("phone  charger benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("device management").must).toEqual([...onlySql, { skill: "device_management", level: 2 }]);
  expect(post("inventory management").must).toEqual([...onlySql, { skill: "inventory_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

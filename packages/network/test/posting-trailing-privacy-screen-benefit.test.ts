import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["privacy screen benefit", "privacy screen benefit program", "privacy screen provided benefit", "privacy screen allowance benefit", "privacy screen stipend benefit", "privacy screen coverage benefit", "privacy screen perk benefit program", "privacy screen access benefit program", "privacy screen benefit provided", "employee privacy screen benefit", "privacy screen benefit program provided", "privacy screen benefits", "privacy screen benefit included", "privacy screen benefit package", "includes privacy screen benefit", "free privacy screen benefit", "privacy screen benefit-program", "privacy-screen benefit-program", "privacy screen benefit plan", "privacy screen benefit offered", "privacy screen benefits program", "privacy screen-benefit", "privacy-screen benefit", "privacy-screen-benefit", "privacy screen-benefit program", "privacy screen benefits package", "employee privacy screen benefits", "privacy screen benefits included", "privacy-screen benefits", "privacy screen benefits plan", "privacy screen benefits offered", "includes privacy screen benefits", "free privacy screen benefits", "a privacy screen benefit", "privacy screen benefits for all employees"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["the privacy screen benefit", "(privacy screen benefit)", "privacy screen benefit?", "privacy screen benefit:", "privacy screen benefits program provided", "privacy\u2013screen benefit", "a privacy screen benefits", "the privacy screen benefits", "free privacy screen benefits program", "includes privacy screen benefit program", "free privacy screen benefit program", "privacy screen benefit available", "privacy screen benefits available", "employee privacy screen benefits program", "our privacy screen benefit", "with privacy screen benefit", "privacy screen\u2013benefit", "privacy screen benefit for employees", "privacy screen benefits for employees", "privacy screen benefit for all employees", "privacy screen benefit for staff", "privacy screen benefits for staff", "privacy screen benefit for all staff", "privacy screen benefits for all staff", "privacy\u2014screen benefit", "privacy screen\u2014benefit", "privacy\u2014screen benefits", "privacy screen\u2014benefits", "privacy\u2013screen benefits", "privacy screen\u2013benefits", "privacy screen-benefits", "privacy-screen-benefits", "privacy screen-benefits program", "privacy-screen benefits program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("privacy screen benefit.").must).toEqual(onlySql);
  expect(post("privacy  screen benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("device management").must).toEqual([...onlySql, { skill: "device_management", level: 2 }]);
  expect(post("inventory management").must).toEqual([...onlySql, { skill: "inventory_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

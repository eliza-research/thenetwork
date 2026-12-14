import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["software license benefit", "software license benefit program", "software license provided benefit", "software license allowance benefit", "software license stipend benefit", "software license coverage benefit", "software license perk benefit program", "software license access benefit program", "software license benefit provided", "employee software license benefit", "software license benefits", "software license benefit included", "software license benefit package", "includes software license benefit", "free software license benefit", "software license benefit-program", "software-license benefit-program", "software license benefit plan", "software license benefit offered", "software license benefits program", "software license-benefit", "software-license benefit", "software-license-benefit", "software license-benefit program", "software license benefits package", "employee software license benefits", "software license benefits included", "software-license benefits", "software license benefits plan", "software license benefits offered", "includes software license benefits", "free software license benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["a software license benefit", "the software license benefit", "(software license benefit)", "software license benefit?", "software license benefit:", "software\u2013license benefit", "a software license benefits", "the software license benefits", "free software license benefits program", "free software license benefit program", "software license benefit available", "software license benefits available", "our software license benefit", "with software license benefit", "software license\u2013benefit", "software license benefit for employees", "software license benefits for employees", "software license benefit for staff", "software license benefits for staff", "software license benefit for all staff", "software license benefits for all staff", "software\u2014license benefit", "software license\u2014benefit", "software\u2014license benefits", "software license\u2014benefits", "software\u2013license benefits", "software license\u2013benefits", "software license-benefits", "software-license-benefits", "software license-benefits program", "software-license benefits program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("software license benefit.").must).toEqual(onlySql);
  expect(post("software  license benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("device management").must).toEqual([...onlySql, { skill: "device_management", level: 2 }]);
  expect(post("inventory management").must).toEqual([...onlySql, { skill: "inventory_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

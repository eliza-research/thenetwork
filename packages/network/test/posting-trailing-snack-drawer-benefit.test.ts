import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["snack drawer benefit", "snack drawer benefit program", "snack drawer provided benefit", "snack drawer allowance benefit", "snack drawer stipend benefit", "snack drawer coverage benefit", "snack drawer perk benefit program", "snack drawer access benefit program", "snack drawer benefit provided", "employee snack drawer benefit", "snack drawer benefit program provided", "snack drawer benefits", "snack drawer benefit included", "snack drawer benefit package", "includes snack drawer benefit", "free snack drawer benefit", "snack drawer benefit-program", "snack-drawer benefit-program", "snack drawer benefit plan", "snack drawer benefit offered", "snack drawer benefits program", "snack drawer-benefit", "snack-drawer benefit", "snack-drawer-benefit", "snack drawer-benefit program", "snack drawer benefits package", "employee snack drawer benefits", "snack drawer benefits included", "snack-drawer benefits", "snack drawer benefits plan", "snack drawer benefits offered", "includes snack drawer benefits", "free snack drawer benefits", "a snack drawer benefit", "the snack drawer benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["(snack drawer benefit)", "snack drawer benefit?", "snack drawer benefit:", "snack drawer benefits program provided", "snack\u2013drawer benefit", "a snack drawer benefits", "the snack drawer benefits", "free snack drawer benefits program", "includes snack drawer benefit program", "free snack drawer benefit program", "snack drawer benefit available", "snack drawer benefits available", "employee snack drawer benefits program", "our snack drawer benefit", "with snack drawer benefit", "snack drawer\u2013benefit", "snack drawer benefit for employees", "snack drawer benefits for employees", "snack drawer benefit for all employees", "snack drawer benefits for all employees", "snack drawer benefit for staff", "snack drawer benefits for staff", "snack drawer benefit for all staff", "snack drawer benefits for all staff", "snack\u2014drawer benefit", "snack drawer\u2014benefit", "snack\u2014drawer benefits", "snack drawer\u2014benefits", "snack\u2013drawer benefits", "snack drawer\u2013benefits", "snack drawer-benefits", "snack-drawer-benefits", "snack drawer-benefits program", "snack-drawer benefits program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("snack drawer benefit.").must).toEqual(onlySql);
  expect(post("snack  drawer benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("catering operations").must).toEqual([...onlySql, { skill: "catering_operations", level: 2 }]);
  expect(post("food service").must).toEqual([...onlySql, { skill: "food_service", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

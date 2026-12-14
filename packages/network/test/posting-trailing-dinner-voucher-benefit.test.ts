import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["dinner voucher benefit", "dinner voucher benefit program", "dinner voucher provided benefit", "dinner voucher allowance benefit", "dinner voucher stipend benefit", "dinner voucher coverage benefit", "dinner voucher perk benefit program", "dinner voucher access benefit program", "dinner voucher benefit provided", "employee dinner voucher benefit", "dinner voucher benefit program provided", "dinner voucher benefits", "dinner voucher benefit included"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["dinner-voucher benefit", "dinner-voucher benefit program", "dinner voucher benefit package", "includes dinner voucher benefit", "free dinner voucher benefit", "dinner voucher benefit-program", "dinner-voucher benefit-program", "dinner voucher-benefit", "dinner-voucher-benefit", "dinner voucher-benefit program", "dinner voucher benefit plan", "dinner voucher benefit offered", "dinner voucher benefits program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("dinner voucher benefit.").must).toEqual(onlySql);
  expect(post("dinner  voucher benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("catering operations").must).toEqual([...onlySql, { skill: "catering_operations", level: 2 }]);
  expect(post("food service").must).toEqual([...onlySql, { skill: "food_service", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

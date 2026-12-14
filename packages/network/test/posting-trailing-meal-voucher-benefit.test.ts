import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["meal voucher benefit", "meal voucher benefit program", "meal voucher provided benefit", "meal voucher allowance benefit", "meal voucher stipend benefit", "meal voucher coverage benefit", "meal voucher perk benefit program", "meal voucher access benefit program", "meal voucher benefit provided", "employee meal voucher benefit", "meal voucher benefit program provided", "meal voucher benefits", "meal voucher benefit included"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["meal-voucher benefit", "meal-voucher benefit program", "meal voucher benefit package", "includes meal voucher benefit", "free meal voucher benefit", "meal voucher benefit-program", "meal-voucher benefit-program", "meal voucher-benefit", "meal-voucher-benefit", "meal voucher-benefit program", "meal voucher benefit plan", "meal voucher benefit offered", "meal voucher benefits program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("meal voucher benefit.").must).toEqual(onlySql);
  expect(post("meal  voucher benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("catering operations").must).toEqual([...onlySql, { skill: "catering_operations", level: 2 }]);
  expect(post("food service").must).toEqual([...onlySql, { skill: "food_service", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["lunch voucher benefit", "lunch voucher benefit program", "lunch voucher provided benefit", "lunch voucher allowance benefit", "lunch voucher stipend benefit", "lunch voucher coverage benefit", "lunch voucher perk benefit program", "lunch voucher access benefit program", "lunch voucher benefit provided", "employee lunch voucher benefit", "lunch voucher benefit program provided", "lunch voucher benefits", "lunch voucher benefit included"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["lunch-voucher benefit", "lunch-voucher benefit program", "lunch voucher benefit package", "includes lunch voucher benefit", "free lunch voucher benefit", "lunch voucher benefit-program", "lunch-voucher benefit-program", "lunch voucher-benefit", "lunch-voucher-benefit", "lunch voucher-benefit program", "lunch voucher benefit plan", "lunch voucher benefit offered", "lunch voucher benefits program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("lunch voucher benefit.").must).toEqual(onlySql);
  expect(post("lunch  voucher benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("catering operations").must).toEqual([...onlySql, { skill: "catering_operations", level: 2 }]);
  expect(post("food service").must).toEqual([...onlySql, { skill: "food_service", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

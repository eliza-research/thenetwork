import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["vacation voucher benefit", "vacation voucher benefit program", "vacation voucher provided benefit", "vacation voucher allowance benefit", "vacation voucher stipend benefit", "vacation voucher coverage benefit", "vacation voucher perk benefit program", "vacation voucher access benefit program", "vacation voucher benefit provided", "employee vacation voucher benefit", "vacation voucher benefits", "vacation voucher benefit included", "vacation-voucher benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["vacation-voucher benefit program", "vacation voucher benefit package", "includes vacation voucher benefit", "free vacation voucher benefit", "vacation voucher benefit-program", "vacation-voucher benefit-program", "vacation voucher-benefit", "vacation-voucher-benefit", "vacation voucher-benefit program", "vacation voucher benefit plan", "vacation voucher benefit offered", "vacation voucher benefits program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("vacation voucher benefit.").must).toEqual(onlySql);
  expect(post("vacation  voucher benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("travel planning").must).toEqual([...onlySql, { skill: "travel_planning", level: 2 }]);
  expect(post("hospitality management").must).toEqual([...onlySql, { skill: "hospitality_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

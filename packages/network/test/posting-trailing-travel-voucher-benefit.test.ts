import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["travel voucher benefit", "travel voucher benefit program", "travel voucher provided benefit", "travel voucher allowance benefit", "travel voucher stipend benefit", "travel voucher coverage benefit", "travel voucher perk benefit program", "travel voucher access benefit program", "travel voucher benefit provided", "employee travel voucher benefit", "travel voucher benefit program provided", "travel voucher benefits", "travel voucher benefit included"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["travel-voucher benefit", "travel-voucher benefit program", "travel voucher benefit package", "includes travel voucher benefit", "free travel voucher benefit", "travel voucher benefit-program", "travel-voucher benefit-program", "travel voucher-benefit", "travel-voucher-benefit", "travel voucher-benefit program", "travel voucher benefit plan", "travel voucher benefit offered", "travel voucher benefits program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("travel voucher benefit.").must).toEqual(onlySql);
  expect(post("travel  voucher benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("travel planning").must).toEqual([...onlySql, { skill: "travel_planning", level: 2 }]);
  expect(post("hospitality management").must).toEqual([...onlySql, { skill: "hospitality_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

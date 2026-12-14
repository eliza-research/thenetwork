import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["smart watch benefit", "smart watch benefit program", "smart watch provided benefit", "smart watch allowance benefit", "smart watch stipend benefit", "smart watch coverage benefit", "smart watch perk benefit program", "smart watch access benefit program", "smart watch benefit provided", "employee smart watch benefit", "smart watch benefit program provided", "smart watch benefits", "smart watch benefit included", "smart watch benefit package", "includes smart watch benefit", "free smart watch benefit", "smart watch benefit-program", "smart-watch benefit-program", "smart watch benefit plan", "smart watch benefit offered", "smart watch benefits program", "smart watch-benefit", "smart-watch benefit", "smart-watch-benefit", "smart watch-benefit program", "smart watch benefits package"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["employee smart watch benefits", "smart watch benefits included", "smart-watch benefits", "smart watch benefits plan", "smart watch benefits offered", "includes smart watch benefits", "free smart watch benefits", "a smart watch benefit", "the smart watch benefit", "(smart watch benefit)", "smart watch benefit?", "smart watch benefit:", "smart watch benefits program provided", "smart\u2013watch benefit", "a smart watch benefits", "the smart watch benefits", "free smart watch benefits program", "includes smart watch benefit program", "free smart watch benefit program", "smart watch benefit available", "smart watch benefits available", "employee smart watch benefits program", "our smart watch benefit", "with smart watch benefit", "smart watch\u2013benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("smart watch benefit.").must).toEqual(onlySql);
  expect(post("smart  watch benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("device management").must).toEqual([...onlySql, { skill: "device_management", level: 2 }]);
  expect(post("inventory management").must).toEqual([...onlySql, { skill: "inventory_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

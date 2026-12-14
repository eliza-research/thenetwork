import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["cell phone benefit", "cell phone benefit program", "cell phone provided benefit", "cell phone allowance benefit", "cell phone stipend benefit", "cell phone coverage benefit", "cell phone perk benefit program", "cell phone access benefit program", "cell phone benefit provided", "employee cell phone benefit", "cell phone benefit program provided", "cell phone benefits", "cell phone benefit included"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["cell-phone benefit", "cell-phone benefit program", "cell phone benefit package", "includes cell phone benefit", "free cell phone benefit", "cell phone benefit-program", "cell-phone benefit-program", "cell phone-benefit", "cell-phone-benefit", "cell phone-benefit program", "cell phone benefit plan", "cell phone benefit offered", "cell phone benefits program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("cell phone benefit.").must).toEqual(onlySql);
  expect(post("cell  phone benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("device management").must).toEqual([...onlySql, { skill: "device_management", level: 2 }]);
  expect(post("inventory management").must).toEqual([...onlySql, { skill: "inventory_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

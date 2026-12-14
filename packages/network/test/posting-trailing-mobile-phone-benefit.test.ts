import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["mobile phone benefit", "mobile phone benefit program", "mobile phone provided benefit", "mobile phone allowance benefit", "mobile phone stipend benefit", "mobile phone coverage benefit", "mobile phone perk benefit program", "mobile phone access benefit program", "mobile phone benefit provided", "employee mobile phone benefit", "mobile phone benefit program provided", "mobile phone benefits", "mobile phone benefit included"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["mobile-phone benefit", "mobile-phone benefit program", "mobile phone benefit package", "includes mobile phone benefit", "free mobile phone benefit", "mobile phone benefit-program", "mobile-phone benefit-program", "mobile phone-benefit", "mobile-phone-benefit", "mobile phone-benefit program", "mobile phone benefit plan", "mobile phone benefit offered", "mobile phone benefits program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("mobile phone benefit.").must).toEqual(onlySql);
  expect(post("mobile  phone benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("device management").must).toEqual([...onlySql, { skill: "device_management", level: 2 }]);
  expect(post("inventory management").must).toEqual([...onlySql, { skill: "inventory_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

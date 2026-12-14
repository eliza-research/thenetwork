import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["password manager benefit", "password manager benefit program", "password manager provided benefit", "password manager allowance benefit", "password manager stipend benefit", "password manager coverage benefit", "password manager perk benefit program", "password manager access benefit program", "password manager benefit provided", "employee password manager benefit", "password manager benefits", "password manager benefit included", "password-manager benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["password-manager benefit program", "password manager benefit package", "includes password manager benefit", "free password manager benefit", "password manager benefit-program", "password-manager benefit-program", "password manager-benefit", "password-manager-benefit", "password manager-benefit program", "password manager benefit plan", "password manager benefit offered", "password manager benefits program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("password manager benefit.").must).toEqual(onlySql);
  expect(post("password  manager benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("device management").must).toEqual([...onlySql, { skill: "device_management", level: 2 }]);
  expect(post("inventory management").must).toEqual([...onlySql, { skill: "inventory_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

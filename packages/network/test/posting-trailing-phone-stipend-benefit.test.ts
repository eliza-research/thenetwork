import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["phone stipend benefit", "phone stipend benefit program", "phone stipend provided benefit", "phone stipend allowance benefit", "phone stipend stipend benefit", "phone stipend coverage benefit", "phone stipend perk benefit program", "phone stipend access benefit program", "phone stipend benefit provided", "employee phone stipend benefit", "phone stipend benefit program provided", "phone stipend benefits", "phone stipend benefit included", "phone stipend benefit package", "includes phone stipend benefit", "free phone stipend benefit", "phone stipend benefit-program", "phone-stipend benefit-program", "phone stipend benefit plan", "phone stipend benefit offered", "phone stipend benefits program", "phone stipend-benefit", "phone-stipend benefit", "phone-stipend-benefit", "phone stipend-benefit program", "phone stipend benefits package"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["employee phone stipend benefits", "phone stipend benefits included", "phone-stipend benefits", "phone stipend benefits plan", "phone stipend benefits offered", "includes phone stipend benefits", "free phone stipend benefits", "a phone stipend benefit", "the phone stipend benefit", "(phone stipend benefit)", "phone stipend benefit?", "phone stipend benefit:", "phone stipend benefits program provided", "phone\u2013stipend benefit", "a phone stipend benefits", "the phone stipend benefits", "free phone stipend benefits program", "includes phone stipend benefit program", "free phone stipend benefit program", "phone stipend benefit available", "phone stipend benefits available", "employee phone stipend benefits program", "our phone stipend benefit", "with phone stipend benefit", "phone stipend\u2013benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("phone stipend benefit.").must).toEqual(onlySql);
  expect(post("phone  stipend benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("device management").must).toEqual([...onlySql, { skill: "device_management", level: 2 }]);
  expect(post("inventory management").must).toEqual([...onlySql, { skill: "inventory_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

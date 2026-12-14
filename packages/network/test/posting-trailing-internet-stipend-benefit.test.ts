import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["internet stipend benefit", "internet stipend benefit program", "internet stipend provided benefit", "internet stipend allowance benefit", "internet stipend stipend benefit", "internet stipend coverage benefit", "internet stipend perk benefit program", "internet stipend access benefit program", "internet stipend benefit provided", "employee internet stipend benefit", "internet stipend benefits", "internet stipend benefit included", "internet stipend benefit package", "includes internet stipend benefit", "free internet stipend benefit", "internet stipend benefit-program", "internet-stipend benefit-program", "internet stipend benefit plan", "internet stipend benefit offered", "internet stipend benefits program", "internet stipend-benefit", "internet-stipend benefit", "internet-stipend-benefit", "internet stipend-benefit program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["internet stipend benefits package", "employee internet stipend benefits", "internet stipend benefits included", "internet-stipend benefits", "internet stipend benefits plan", "internet stipend benefits offered", "includes internet stipend benefits", "free internet stipend benefits", "a internet stipend benefit", "the internet stipend benefit", "(internet stipend benefit)", "internet stipend benefit?", "internet stipend benefit:", "internet\u2013stipend benefit", "a internet stipend benefits", "the internet stipend benefits", "free internet stipend benefits program", "free internet stipend benefit program", "internet stipend benefit available", "internet stipend benefits available", "our internet stipend benefit", "with internet stipend benefit", "internet stipend\u2013benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("internet stipend benefit.").must).toEqual(onlySql);
  expect(post("internet  stipend benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("device management").must).toEqual([...onlySql, { skill: "device_management", level: 2 }]);
  expect(post("inventory management").must).toEqual([...onlySql, { skill: "inventory_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

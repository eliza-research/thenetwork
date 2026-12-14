import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["mechanical keyboard benefit", "mechanical keyboard benefit program", "mechanical keyboard provided benefit", "mechanical keyboard allowance benefit", "mechanical keyboard stipend benefit", "mechanical keyboard coverage benefit", "mechanical keyboard perk benefit program", "mechanical keyboard benefit provided", "employee mechanical keyboard benefit", "mechanical keyboard benefits", "mechanical keyboard benefit included", "mechanical keyboard benefit package", "includes mechanical keyboard benefit", "free mechanical keyboard benefit", "mechanical keyboard benefit-program", "mechanical-keyboard benefit-program", "mechanical keyboard benefit plan", "mechanical keyboard benefit offered", "mechanical keyboard benefits program", "mechanical keyboard-benefit", "mechanical-keyboard benefit", "mechanical-keyboard-benefit", "mechanical keyboard-benefit program", "mechanical keyboard benefits package", "employee mechanical keyboard benefits", "mechanical keyboard benefits included", "mechanical-keyboard benefits", "mechanical keyboard benefits plan", "mechanical keyboard benefits offered"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["includes mechanical keyboard benefits", "free mechanical keyboard benefits", "a mechanical keyboard benefit", "the mechanical keyboard benefit", "(mechanical keyboard benefit)", "mechanical keyboard benefit?", "mechanical keyboard benefit:", "mechanical\u2013keyboard benefit", "a mechanical keyboard benefits", "the mechanical keyboard benefits", "free mechanical keyboard benefit program", "mechanical keyboard benefit available", "mechanical keyboard benefits available", "our mechanical keyboard benefit", "with mechanical keyboard benefit", "mechanical keyboard\u2013benefit", "mechanical keyboard benefit for staff", "mechanical keyboard benefits for staff", "mechanical\u2014keyboard benefit", "mechanical keyboard\u2014benefit", "mechanical\u2014keyboard benefits", "mechanical keyboard\u2014benefits", "mechanical\u2013keyboard benefits", "mechanical keyboard\u2013benefits", "mechanical keyboard-benefits", "mechanical-keyboard-benefits", "mechanical keyboard-benefits program", "mechanical-keyboard benefits program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("mechanical keyboard benefit.").must).toEqual(onlySql);
  expect(post("mechanical  keyboard benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("device management").must).toEqual([...onlySql, { skill: "device_management", level: 2 }]);
  expect(post("inventory management").must).toEqual([...onlySql, { skill: "inventory_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

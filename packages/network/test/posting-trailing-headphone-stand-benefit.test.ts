import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["headphone stand benefit", "headphone stand benefit program", "headphone stand provided benefit", "headphone stand allowance benefit", "headphone stand stipend benefit", "headphone stand coverage benefit", "headphone stand perk benefit program", "headphone stand access benefit program", "headphone stand benefit provided", "employee headphone stand benefit", "headphone stand benefit program provided", "headphone stand benefits", "headphone stand benefit included", "headphone stand benefit package", "includes headphone stand benefit", "free headphone stand benefit", "headphone stand benefit-program", "headphone-stand benefit-program", "headphone stand benefit plan", "headphone stand benefit offered", "headphone stand benefits program", "headphone stand-benefit", "headphone-stand benefit", "headphone-stand-benefit", "headphone stand-benefit program", "headphone stand benefits package", "employee headphone stand benefits", "headphone stand benefits included", "headphone-stand benefits", "headphone stand benefits plan", "headphone stand benefits offered", "includes headphone stand benefits", "free headphone stand benefits", "a headphone stand benefit", "the headphone stand benefit", "(headphone stand benefit)", "headphone stand benefit?", "headphone stand benefit:", "headphone\u2013stand benefit", "a headphone stand benefits", "the headphone stand benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["free headphone stand benefits program", "includes headphone stand benefit program", "free headphone stand benefit program", "headphone stand benefit available", "headphone stand benefits available", "our headphone stand benefit", "with headphone stand benefit", "headphone stand\u2013benefit", "headphone stand benefit for employees", "headphone stand benefits for employees", "headphone stand benefit for staff", "headphone stand benefits for staff", "headphone stand benefit for all staff", "headphone stand benefits for all staff", "headphone\u2014stand benefit", "headphone stand\u2014benefit", "headphone\u2014stand benefits", "headphone stand\u2014benefits", "headphone\u2013stand benefits", "headphone stand\u2013benefits", "headphone stand-benefits", "headphone-stand-benefits", "headphone stand-benefits program", "headphone-stand benefits program", "headphone stand benefit for all employees", "headphone stand benefits for all employees", "headphone-stand benefit program", "headphone-stand benefit plan", "headphone-stand benefits plan", "headphone stand benefit programs", "headphone stand benefits programs", "headphone stand benefits-program", "headphone\u2013stand benefit program", "headphone\u2014stand benefit program", "a headphone stand benefit program", "the headphone stand benefit program", "a headphone stand benefits program", "headphone\u2013stand\u2013benefit", "headphone\u2013stand\u2013benefits", "headphone\u2014stand\u2014benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("headphone stand benefit.").must).toEqual(onlySql);
  expect(post("headphone  stand benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("device management").must).toEqual([...onlySql, { skill: "device_management", level: 2 }]);
  expect(post("inventory management").must).toEqual([...onlySql, { skill: "inventory_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

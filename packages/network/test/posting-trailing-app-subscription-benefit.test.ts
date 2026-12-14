import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["app subscription benefit", "app subscription benefit program", "app subscription provided benefit", "app subscription allowance benefit", "app subscription stipend benefit", "app subscription coverage benefit", "app subscription perk benefit program", "app subscription access benefit program", "app subscription benefit provided", "employee app subscription benefit", "app subscription benefits", "app subscription benefit included", "app subscription benefit package", "includes app subscription benefit", "free app subscription benefit", "app subscription benefit-program", "app-subscription benefit-program", "app subscription benefit plan", "app subscription benefit offered", "app subscription benefits program", "app subscription-benefit", "app-subscription benefit", "app-subscription-benefit", "app subscription-benefit program", "app subscription benefits package", "employee app subscription benefits", "app subscription benefits included", "app-subscription benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["app subscription benefits plan", "app subscription benefits offered", "includes app subscription benefits", "free app subscription benefits", "a app subscription benefit", "the app subscription benefit", "(app subscription benefit)", "app subscription benefit?", "app subscription benefit:", "app\u2013subscription benefit", "a app subscription benefits", "the app subscription benefits", "free app subscription benefits program", "free app subscription benefit program", "app subscription benefit available", "app subscription benefits available", "our app subscription benefit", "with app subscription benefit", "app subscription\u2013benefit", "app subscription benefit for employees", "app subscription benefits for employees", "app subscription benefit for staff", "app subscription benefits for staff", "app subscription benefit for all staff", "app subscription benefits for all staff", "app\u2014subscription benefit", "app subscription\u2014benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("app subscription benefit.").must).toEqual(onlySql);
  expect(post("app  subscription benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("device management").must).toEqual([...onlySql, { skill: "device_management", level: 2 }]);
  expect(post("inventory management").must).toEqual([...onlySql, { skill: "inventory_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["ice machine benefit", "ice machine benefit program", "ice machine provided benefit", "ice machine allowance benefit", "ice machine stipend benefit", "ice machine coverage benefit", "ice machine perk benefit program", "ice machine access benefit program", "ice machine benefit provided", "employee ice machine benefit", "ice machine benefit program provided", "ice machine benefits", "ice machine benefit included", "ice machine benefit package", "includes ice machine benefit", "free ice machine benefit", "ice machine benefit-program", "ice-machine benefit-program", "ice machine benefit plan", "ice machine benefit offered", "ice machine benefits program", "ice machine-benefit", "ice-machine benefit", "ice-machine-benefit", "ice machine-benefit program", "ice machine benefits package", "employee ice machine benefits", "ice machine benefits included", "ice-machine benefits", "ice machine benefits plan", "ice machine benefits offered", "includes ice machine benefits", "free ice machine benefits", "a ice machine benefit", "the ice machine benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["(ice machine benefit)", "ice machine benefit?", "ice machine benefit:", "ice machine benefits program provided", "ice\u2013machine benefit", "a ice machine benefits", "the ice machine benefits", "free ice machine benefits program", "includes ice machine benefit program", "free ice machine benefit program", "ice machine benefit available", "ice machine benefits available", "employee ice machine benefits program", "our ice machine benefit", "with ice machine benefit", "ice machine\u2013benefit", "ice machine benefit for employees", "ice machine benefits for employees", "ice machine benefit for all employees", "ice machine benefits for all employees", "ice machine benefit for staff", "ice machine benefits for staff", "ice machine benefit for all staff", "ice machine benefits for all staff", "ice\u2014machine benefit", "ice machine\u2014benefit", "ice\u2014machine benefits", "ice machine\u2014benefits", "ice\u2013machine benefits", "ice machine\u2013benefits", "ice machine-benefits", "ice-machine-benefits", "ice machine-benefits program", "ice-machine benefits program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("ice machine benefit.").must).toEqual(onlySql);
  expect(post("ice  machine benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("catering operations").must).toEqual([...onlySql, { skill: "catering_operations", level: 2 }]);
  expect(post("food service").must).toEqual([...onlySql, { skill: "food_service", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

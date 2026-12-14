import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["water station benefit", "water station benefit program", "water station provided benefit", "water station allowance benefit", "water station stipend benefit", "water station coverage benefit", "water station perk benefit program", "water station access benefit program", "water station benefit provided", "employee water station benefit", "water station benefit program provided", "water station benefits", "water station benefit included", "water station benefit package", "includes water station benefit", "free water station benefit", "water station benefit-program", "water-station benefit-program", "water station benefit plan", "water station benefit offered", "water station benefits program", "water station-benefit", "water-station benefit", "water-station-benefit", "water station-benefit program", "water station benefits package", "employee water station benefits", "water station benefits included", "water-station benefits", "water station benefits plan", "water station benefits offered", "includes water station benefits", "free water station benefits", "a water station benefit", "the water station benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["(water station benefit)", "water station benefit?", "water station benefit:", "water station benefits program provided", "water\u2013station benefit", "a water station benefits", "the water station benefits", "free water station benefits program", "includes water station benefit program", "free water station benefit program", "water station benefit available", "water station benefits available", "employee water station benefits program", "our water station benefit", "with water station benefit", "water station\u2013benefit", "water station benefit for employees", "water station benefits for employees", "water station benefit for all employees", "water station benefits for all employees", "water station benefit for staff", "water station benefits for staff", "water station benefit for all staff", "water station benefits for all staff", "water\u2014station benefit", "water station\u2014benefit", "water\u2014station benefits", "water station\u2014benefits", "water\u2013station benefits", "water station\u2013benefits", "water station-benefits", "water-station-benefits", "water station-benefits program", "water-station benefits program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("water station benefit.").must).toEqual(onlySql);
  expect(post("water  station benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("catering operations").must).toEqual([...onlySql, { skill: "catering_operations", level: 2 }]);
  expect(post("food service").must).toEqual([...onlySql, { skill: "food_service", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

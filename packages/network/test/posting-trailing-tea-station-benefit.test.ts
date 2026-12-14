import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["tea station benefit", "tea station benefit program", "tea station provided benefit", "tea station allowance benefit", "tea station stipend benefit", "tea station coverage benefit", "tea station perk benefit program", "tea station access benefit program", "tea station benefit provided", "employee tea station benefit", "tea station benefit program provided", "tea station benefits", "tea station benefit included", "tea station benefit package", "includes tea station benefit", "free tea station benefit", "tea station benefit-program", "tea-station benefit-program", "tea station benefit plan", "tea station benefit offered", "tea station benefits program", "tea station-benefit", "tea-station benefit", "tea-station-benefit", "tea station-benefit program", "tea station benefits package", "employee tea station benefits", "tea station benefits included", "tea-station benefits", "tea station benefits plan", "tea station benefits offered", "includes tea station benefits", "free tea station benefits", "a tea station benefit", "the tea station benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["(tea station benefit)", "tea station benefit?", "tea station benefit:", "tea station benefits program provided", "tea\u2013station benefit", "a tea station benefits", "the tea station benefits", "free tea station benefits program", "includes tea station benefit program", "free tea station benefit program", "tea station benefit available", "tea station benefits available", "employee tea station benefits program", "our tea station benefit", "with tea station benefit", "tea station\u2013benefit", "tea station benefit for employees", "tea station benefits for employees", "tea station benefit for all employees", "tea station benefits for all employees", "tea station benefit for staff", "tea station benefits for staff", "tea station benefit for all staff", "tea station benefits for all staff", "tea\u2014station benefit", "tea station\u2014benefit", "tea\u2014station benefits", "tea station\u2014benefits", "tea\u2013station benefits", "tea station\u2013benefits", "tea station-benefits", "tea-station-benefits", "tea station-benefits program", "tea-station benefits program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("tea station benefit.").must).toEqual(onlySql);
  expect(post("tea  station benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("catering operations").must).toEqual([...onlySql, { skill: "catering_operations", level: 2 }]);
  expect(post("food service").must).toEqual([...onlySql, { skill: "food_service", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

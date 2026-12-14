import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["rental car benefit", "rental car benefit program", "rental car provided benefit", "rental car allowance benefit", "rental car stipend benefit", "rental car coverage benefit", "rental car perk benefit program", "rental car access benefit program", "rental car benefit provided", "employee rental car benefit", "rental car benefit program provided", "rental car benefits", "rental car benefit included", "rental car benefit package", "includes rental car benefit", "free rental car benefit", "rental car benefit-program", "rental-car benefit-program", "rental car benefit plan", "rental car benefit offered", "rental car benefits program", "rental car-benefit", "rental-car benefit", "rental-car-benefit", "rental car-benefit program", "rental car benefits package", "employee rental car benefits", "rental car benefits included", "rental-car benefits", "rental car benefits plan", "rental car benefits offered", "includes rental car benefits", "free rental car benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["a rental car benefit", "the rental car benefit", "(rental car benefit)", "rental car benefit?", "rental car benefit:", "rental car benefits program provided", "rental\u2013car benefit", "a rental car benefits", "the rental car benefits", "free rental car benefits program", "includes rental car benefit program", "free rental car benefit program", "rental car benefit available", "rental car benefits available", "employee rental car benefits program", "our rental car benefit", "with rental car benefit", "rental car\u2013benefit", "rental car benefit for employees", "rental car benefits for employees", "rental car benefit for all employees", "rental car benefits for all employees", "rental car benefit for staff", "rental car benefits for staff", "rental car benefit for all staff", "rental car benefits for all staff", "rental\u2014car benefit", "rental car\u2014benefit", "rental\u2014car benefits", "rental car\u2014benefits", "rental\u2013car benefits", "rental car\u2013benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("rental car benefit.").must).toEqual(onlySql);
  expect(post("rental  car benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("travel planning").must).toEqual([...onlySql, { skill: "travel_planning", level: 2 }]);
  expect(post("hospitality management").must).toEqual([...onlySql, { skill: "hospitality_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

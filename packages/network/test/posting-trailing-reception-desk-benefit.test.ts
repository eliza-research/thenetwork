import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["reception desk benefit", "reception desk benefit program", "reception desk provided benefit", "reception desk allowance benefit", "reception desk stipend benefit", "reception desk coverage benefit", "reception desk perk benefit program", "reception desk access benefit program", "reception desk benefit provided", "employee reception desk benefit", "reception desk benefit program provided", "reception desk benefits", "reception desk benefit included", "reception desk benefit package", "includes reception desk benefit", "free reception desk benefit", "reception desk benefit-program", "reception-desk benefit-program", "reception desk benefit plan", "reception desk benefit offered", "reception desk benefits program", "reception desk-benefit", "reception-desk benefit", "reception-desk-benefit", "reception desk-benefit program", "reception desk benefits package", "employee reception desk benefits", "reception desk benefits included", "reception-desk benefits", "reception desk benefits plan", "reception desk benefits offered", "includes reception desk benefits", "free reception desk benefits", "a reception desk benefit", "the reception desk benefit", "(reception desk benefit)", "reception desk benefit?", "reception desk benefit:", "reception desk benefits program provided", "reception\u2013desk benefit", "a reception desk benefits", "the reception desk benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["free reception desk benefits program", "includes reception desk benefit program", "free reception desk benefit program", "reception desk benefit available", "reception desk benefits available", "employee reception desk benefits program", "our reception desk benefit", "with reception desk benefit", "reception desk\u2013benefit", "reception desk benefit for employees", "reception desk benefits for employees", "reception desk benefit for all employees", "reception desk benefit for staff", "reception desk benefits for staff", "reception desk benefit for all staff", "reception desk benefits for all staff", "reception\u2014desk benefit", "reception desk\u2014benefit", "reception\u2014desk benefits", "reception desk\u2014benefits", "reception\u2013desk benefits", "reception desk\u2013benefits", "reception desk-benefits", "reception-desk-benefits", "reception desk-benefits program", "reception-desk benefits program", "reception desk benefits for all employees", "reception-desk benefit program", "reception-desk benefit plan", "reception-desk benefits plan", "reception desk benefit programs", "reception desk benefits programs", "reception desk benefits-program", "reception\u2013desk benefit program", "reception\u2014desk benefit program", "a reception desk benefit program", "the reception desk benefit program", "a reception desk benefits program", "reception\u2013desk\u2013benefit", "reception\u2013desk\u2013benefits", "reception\u2014desk\u2014benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("reception desk benefit.").must).toEqual(onlySql);
  expect(post("reception  desk benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("event planning").must).toEqual([...onlySql, { skill: "event_planning", level: 2 }]);
  expect(post("facilities management").must).toEqual([...onlySql, { skill: "facilities_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["desk fan benefit", "desk fan benefit program", "desk fan provided benefit", "desk fan allowance benefit", "desk fan stipend benefit", "desk fan coverage benefit", "desk fan perk benefit program", "desk fan access benefit program", "desk fan benefit provided", "employee desk fan benefit", "desk fan benefit program provided", "desk fan benefits", "desk fan benefit included", "desk fan benefit package", "includes desk fan benefit", "free desk fan benefit", "desk fan benefit-program", "desk-fan benefit-program", "desk fan benefit plan", "desk fan benefit offered", "desk fan benefits program", "desk fan-benefit", "desk-fan benefit", "desk-fan-benefit", "desk fan-benefit program", "desk fan benefits package", "employee desk fan benefits", "desk fan benefits included", "desk-fan benefits", "desk fan benefits plan", "desk fan benefits offered", "includes desk fan benefits", "free desk fan benefits", "a desk fan benefit", "the desk fan benefit", "desk-fan benefit program", "desk-fan benefit plan", "desk-fan benefits plan", "desk fan benefit programs", "desk fan benefits programs", "desk fan benefits-program", "desk\u2013fan benefit program", "desk\u2014fan benefit program", "a desk fan benefit program", "the desk fan benefit program", "a desk fan benefits program", "desk\u2013fan\u2013benefit", "desk\u2013fan\u2013benefits", "desk\u2014fan\u2014benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["(desk fan benefit)", "desk fan benefit?", "desk fan benefit:", "desk fan benefits program provided", "desk\u2013fan benefit", "a desk fan benefits", "the desk fan benefits", "free desk fan benefits program", "includes desk fan benefit program", "free desk fan benefit program", "desk fan benefit available", "desk fan benefits available", "employee desk fan benefits program", "our desk fan benefit", "with desk fan benefit", "desk fan\u2013benefit", "desk fan benefit for employees", "desk fan benefits for employees", "desk fan benefit for all employees", "desk fan benefits for all employees", "desk fan benefit for staff", "desk fan benefits for staff", "desk fan benefit for all staff", "desk fan benefits for all staff", "desk\u2014fan benefit", "desk fan\u2014benefit", "desk\u2014fan benefits", "desk fan\u2014benefits", "desk\u2013fan benefits", "desk fan\u2013benefits", "desk fan-benefits", "desk-fan-benefits", "desk fan-benefits program", "desk-fan benefits program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("desk fan benefit.").must).toEqual(onlySql);
  expect(post("desk  fan benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("event planning").must).toEqual([...onlySql, { skill: "event_planning", level: 2 }]);
  expect(post("facilities management").must).toEqual([...onlySql, { skill: "facilities_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

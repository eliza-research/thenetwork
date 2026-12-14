import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["train ticket benefit", "train ticket benefit program", "train ticket provided benefit", "train ticket allowance benefit", "train ticket stipend benefit", "train ticket coverage benefit", "train ticket perk benefit program", "train ticket access benefit program", "train ticket benefit provided", "employee train ticket benefit", "train ticket benefit program provided", "train ticket benefits", "train ticket benefit included", "train ticket benefit package", "includes train ticket benefit", "free train ticket benefit", "train ticket benefit-program", "train-ticket benefit-program", "train ticket benefit plan", "train ticket benefit offered", "train ticket benefits program", "train ticket-benefit", "train-ticket benefit", "train-ticket-benefit", "train ticket-benefit program", "train ticket benefits package", "employee train ticket benefits", "train ticket benefits included", "train-ticket benefits", "train ticket benefits plan", "train ticket benefits offered", "includes train ticket benefits", "free train ticket benefits", "a train ticket benefit", "train-ticket benefit program", "train-ticket benefit plan", "train-ticket benefits plan", "train ticket benefit programs", "train ticket benefits programs", "train ticket benefits-program", "train\u2013ticket benefit program", "train\u2014ticket benefit program", "a train ticket benefit program", "the train ticket benefit program", "a train ticket benefits program", "train\u2013ticket\u2013benefit", "train\u2013ticket\u2013benefits", "train\u2014ticket\u2014benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["the train ticket benefit", "(train ticket benefit)", "train ticket benefit?", "train ticket benefit:", "train ticket benefits program provided", "train\u2013ticket benefit", "a train ticket benefits", "the train ticket benefits", "free train ticket benefits program", "includes train ticket benefit program", "free train ticket benefit program", "train ticket benefit available", "train ticket benefits available", "employee train ticket benefits program", "our train ticket benefit", "with train ticket benefit", "train ticket\u2013benefit", "train ticket benefit for employees", "train ticket benefits for employees", "train ticket benefit for all employees", "train ticket benefits for all employees", "train ticket benefit for staff", "train ticket benefits for staff", "train ticket benefit for all staff", "train ticket benefits for all staff", "train\u2014ticket benefit", "train ticket\u2014benefit", "train\u2014ticket benefits", "train ticket\u2014benefits", "train\u2013ticket benefits", "train ticket\u2013benefits", "train ticket-benefits", "train-ticket-benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("train ticket benefit.").must).toEqual(onlySql);
  expect(post("train  ticket benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("fleet management").must).toEqual([...onlySql, { skill: "fleet_management", level: 2 }]);
  expect(post("vehicle maintenance").must).toEqual([...onlySql, { skill: "vehicle_maintenance", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

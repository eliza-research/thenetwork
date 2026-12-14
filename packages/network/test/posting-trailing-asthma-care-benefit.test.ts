import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["asthma care benefit", "asthma care benefit program", "asthma care provided benefit", "asthma care allowance benefit", "asthma care stipend benefit", "asthma care coverage benefit", "asthma care perk benefit program", "asthma care access benefit program", "asthma care benefit provided", "employee asthma care benefit", "asthma care benefit program provided", "asthma care benefits", "asthma care benefit included", "asthma care benefit package", "includes asthma care benefit", "free asthma care benefit", "asthma care benefit-program", "asthma-care benefit-program", "asthma care benefit plan", "asthma care benefit offered", "asthma care benefits program", "asthma care-benefit", "asthma-care benefit", "asthma-care-benefit", "asthma care-benefit program", "asthma care benefits package", "employee asthma care benefits", "asthma care benefits included", "asthma-care benefits", "asthma care benefits plan", "asthma care benefits offered", "includes asthma care benefits", "free asthma care benefits", "a asthma care benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["the asthma care benefit", "(asthma care benefit)", "asthma care benefit?", "asthma care benefit:", "asthma care benefits program provided", "asthma\u2013care benefit", "a asthma care benefits", "the asthma care benefits", "free asthma care benefits program", "includes asthma care benefit program", "free asthma care benefit program", "asthma care benefit available", "asthma care benefits available", "employee asthma care benefits program", "our asthma care benefit", "with asthma care benefit", "asthma care\u2013benefit", "asthma care benefit for employees", "asthma care benefits for employees", "asthma care benefit for all employees", "asthma care benefits for all employees", "asthma care benefit for staff", "asthma care benefits for staff", "asthma care benefit for all staff", "asthma care benefits for all staff", "asthma\u2014care benefit", "asthma care\u2014benefit", "asthma\u2014care benefits", "asthma care\u2014benefits", "asthma\u2013care benefits", "asthma care\u2013benefits", "asthma care-benefits", "asthma-care-benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("asthma care benefit.").must).toEqual(onlySql);
  expect(post("asthma  care benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("patient services").must).toEqual([...onlySql, { skill: "patient_services", level: 2 }]);
  expect(post("health coaching").must).toEqual([...onlySql, { skill: "health_coaching", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

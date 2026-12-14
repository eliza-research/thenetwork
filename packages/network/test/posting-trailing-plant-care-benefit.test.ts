import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["plant care benefit", "plant care benefit program", "plant care provided benefit", "plant care allowance benefit", "plant care stipend benefit", "plant care coverage benefit", "plant care perk benefit program", "plant care access benefit program", "plant care benefit provided", "employee plant care benefit", "plant care benefit program provided", "plant care benefits", "plant care benefit included", "plant care benefit package", "includes plant care benefit", "free plant care benefit", "plant care benefit-program", "plant-care benefit-program", "plant care benefit plan", "plant care benefit offered", "plant care benefits program", "plant care-benefit", "plant-care benefit", "plant-care-benefit", "plant care-benefit program", "plant care benefits package", "employee plant care benefits", "plant care benefits included", "plant-care benefits", "plant care benefits plan", "plant care benefits offered", "includes plant care benefits", "free plant care benefits", "a plant care benefit", "the plant care benefit", "(plant care benefit)", "plant care benefit?", "plant care benefit:", "plant care benefits program provided", "plant\u2013care benefit", "a plant care benefits", "the plant care benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["free plant care benefits program", "includes plant care benefit program", "free plant care benefit program", "plant care benefit available", "plant care benefits available", "employee plant care benefits program", "our plant care benefit", "with plant care benefit", "plant care\u2013benefit", "plant care benefit for employees", "plant care benefits for employees", "plant care benefit for all employees", "plant care benefits for all employees", "plant care benefit for staff", "plant care benefits for staff", "plant care benefit for all staff", "plant care benefits for all staff", "plant\u2014care benefit", "plant care\u2014benefit", "plant\u2014care benefits", "plant care\u2014benefits", "plant\u2013care benefits", "plant care\u2013benefits", "plant care-benefits", "plant-care-benefits", "plant care-benefits program", "plant-care benefits program", "plant-care benefit program", "plant-care benefit plan", "plant-care benefits plan", "plant care benefit programs", "plant care benefits programs", "plant care benefits-program", "plant\u2013care benefit program", "plant\u2014care benefit program", "a plant care benefit program", "the plant care benefit program", "a plant care benefits program", "plant\u2013care\u2013benefit", "plant\u2013care\u2013benefits", "plant\u2014care\u2014benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("plant care benefit.").must).toEqual(onlySql);
  expect(post("plant  care benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("event planning").must).toEqual([...onlySql, { skill: "event_planning", level: 2 }]);
  expect(post("facilities management").must).toEqual([...onlySql, { skill: "facilities_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

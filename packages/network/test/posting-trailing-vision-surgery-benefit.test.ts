import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["vision surgery benefit", "vision surgery benefit program", "vision surgery provided benefit", "vision surgery allowance benefit", "vision surgery stipend benefit", "vision surgery coverage benefit", "vision surgery perk benefit program", "vision surgery access benefit program", "vision surgery benefit provided", "employee vision surgery benefit", "vision surgery benefit program provided", "vision surgery benefits", "vision surgery benefit included", "vision surgery benefit package", "includes vision surgery benefit", "free vision surgery benefit", "vision surgery benefit-program", "vision-surgery benefit-program", "vision surgery benefit plan", "vision surgery benefit offered", "vision surgery benefits program", "vision surgery-benefit", "vision-surgery benefit", "vision-surgery-benefit", "vision surgery-benefit program", "vision surgery benefits package", "employee vision surgery benefits", "vision surgery benefits included", "vision-surgery benefits", "vision surgery benefits plan", "vision surgery benefits offered", "includes vision surgery benefits", "free vision surgery benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["a vision surgery benefit", "the vision surgery benefit", "(vision surgery benefit)", "vision surgery benefit?", "vision surgery benefit:", "vision surgery benefits program provided", "vision\u2013surgery benefit", "a vision surgery benefits", "the vision surgery benefits", "free vision surgery benefits program", "includes vision surgery benefit program", "free vision surgery benefit program", "vision surgery benefit available", "vision surgery benefits available", "employee vision surgery benefits program", "our vision surgery benefit", "with vision surgery benefit", "vision surgery\u2013benefit", "vision surgery benefit for employees", "vision surgery benefits for employees", "vision surgery benefit for all employees", "vision surgery benefit for staff", "vision surgery benefits for staff", "vision surgery benefit for all staff", "vision surgery benefits for all staff", "vision\u2014surgery benefit", "vision surgery\u2014benefit", "vision\u2014surgery benefits", "vision surgery\u2014benefits", "vision\u2013surgery benefits", "vision surgery\u2013benefits", "vision surgery-benefits", "vision-surgery-benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("vision surgery benefit.").must).toEqual(onlySql);
  expect(post("vision  surgery benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("patient services").must).toEqual([...onlySql, { skill: "patient_services", level: 2 }]);
  expect(post("health coaching").must).toEqual([...onlySql, { skill: "health_coaching", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

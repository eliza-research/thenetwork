import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["office stipend benefit", "office stipend benefit program", "office stipend provided benefit", "office stipend allowance benefit", "office stipend stipend benefit", "office stipend coverage benefit", "office stipend perk benefit program", "office stipend access benefit program", "office stipend benefit provided", "employee office stipend benefit", "office stipend benefit program provided", "office stipend benefits", "office stipend benefit included", "office stipend benefit package", "includes office stipend benefit", "free office stipend benefit", "office stipend benefit-program", "office-stipend benefit-program", "office stipend benefit plan", "office stipend benefit offered", "office stipend benefits program", "office stipend-benefit", "office-stipend benefit", "office-stipend-benefit", "office stipend-benefit program", "office stipend benefits package", "employee office stipend benefits", "office stipend benefits included", "office-stipend benefits", "office stipend benefits plan"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["office stipend benefits offered", "includes office stipend benefits", "free office stipend benefits", "a office stipend benefit", "the office stipend benefit", "(office stipend benefit)", "office stipend benefit?", "office stipend benefit:", "office stipend benefits program provided", "office\u2013stipend benefit", "a office stipend benefits", "the office stipend benefits", "free office stipend benefits program", "includes office stipend benefit program", "free office stipend benefit program", "office stipend benefit available", "office stipend benefits available", "employee office stipend benefits program", "our office stipend benefit", "with office stipend benefit", "office stipend\u2013benefit", "office stipend benefit for employees", "office stipend benefits for employees", "office stipend benefit for all employees", "office stipend benefit for staff", "office stipend benefits for staff", "office stipend benefit for all staff", "office stipend benefits for all staff", "office\u2014stipend benefit", "office stipend\u2014benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("office stipend benefit.").must).toEqual(onlySql);
  expect(post("office  stipend benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("event planning").must).toEqual([...onlySql, { skill: "event_planning", level: 2 }]);
  expect(post("facilities management").must).toEqual([...onlySql, { skill: "facilities_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

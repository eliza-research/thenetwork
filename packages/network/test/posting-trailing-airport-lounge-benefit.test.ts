import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["airport lounge benefit", "airport lounge benefit program", "airport lounge provided benefit", "airport lounge allowance benefit", "airport lounge stipend benefit", "airport lounge coverage benefit", "airport lounge perk benefit program", "airport lounge access benefit program", "airport lounge benefit provided", "employee airport lounge benefit", "airport lounge benefit program provided", "airport lounge benefits", "airport lounge benefit included", "airport lounge benefit package", "includes airport lounge benefit", "free airport lounge benefit", "airport lounge benefit-program", "airport-lounge benefit-program", "airport lounge benefit plan", "airport lounge benefit offered", "airport lounge benefits program", "airport lounge-benefit", "airport-lounge benefit", "airport-lounge-benefit", "airport lounge-benefit program", "airport lounge benefits package", "employee airport lounge benefits", "airport lounge benefits included", "airport-lounge benefits", "airport lounge benefits plan", "airport lounge benefits offered", "includes airport lounge benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["free airport lounge benefits", "a airport lounge benefit", "the airport lounge benefit", "(airport lounge benefit)", "airport lounge benefit?", "airport lounge benefit:", "airport lounge benefits program provided", "airport\u2013lounge benefit", "a airport lounge benefits", "the airport lounge benefits", "free airport lounge benefits program", "includes airport lounge benefit program", "free airport lounge benefit program", "airport lounge benefit available", "airport lounge benefits available", "employee airport lounge benefits program", "our airport lounge benefit", "with airport lounge benefit", "airport lounge\u2013benefit", "airport lounge benefit for employees", "airport lounge benefits for employees", "airport lounge benefit for all employees", "airport lounge benefit for staff", "airport lounge benefits for staff", "airport lounge benefit for all staff", "airport lounge benefits for all staff", "airport\u2014lounge benefit", "airport lounge\u2014benefit", "airport\u2014lounge benefits", "airport lounge\u2014benefits", "airport\u2013lounge benefits", "airport lounge\u2013benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("airport lounge benefit.").must).toEqual(onlySql);
  expect(post("airport  lounge benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("travel planning").must).toEqual([...onlySql, { skill: "travel_planning", level: 2 }]);
  expect(post("hospitality management").must).toEqual([...onlySql, { skill: "hospitality_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

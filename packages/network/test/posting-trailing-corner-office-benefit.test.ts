import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["corner office benefit", "corner office benefit program", "corner office provided benefit", "corner office allowance benefit", "corner office stipend benefit", "corner office coverage benefit", "corner office perk benefit program", "corner office access benefit program", "corner office benefit provided", "employee corner office benefit", "corner office benefit program provided", "corner office benefits", "corner office benefit included", "corner office benefit package", "includes corner office benefit", "free corner office benefit", "corner office benefit-program", "corner-office benefit-program", "corner office benefit plan", "corner office benefit offered", "corner office benefits program", "corner office-benefit", "corner-office benefit", "corner-office-benefit", "corner office-benefit program", "corner office benefits package", "employee corner office benefits", "corner office benefits included", "corner-office benefits", "corner office benefits plan", "corner office benefits offered", "includes corner office benefits", "free corner office benefits", "a corner office benefit", "the corner office benefit", "corner-office benefit program", "corner-office benefit plan", "corner-office benefits plan", "corner office benefit programs", "corner office benefits programs", "corner office benefits-program", "corner\u2013office benefit program", "corner\u2014office benefit program", "a corner office benefit program", "the corner office benefit program", "a corner office benefits program", "corner\u2013office\u2013benefit", "corner\u2013office\u2013benefits", "corner\u2014office\u2014benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["(corner office benefit)", "corner office benefit?", "corner office benefit:", "corner office benefits program provided", "corner\u2013office benefit", "a corner office benefits", "the corner office benefits", "free corner office benefits program", "includes corner office benefit program", "free corner office benefit program", "corner office benefit available", "corner office benefits available", "employee corner office benefits program", "our corner office benefit", "with corner office benefit", "corner office\u2013benefit", "corner office benefit for employees", "corner office benefits for employees", "corner office benefit for all employees", "corner office benefits for all employees", "corner office benefit for staff", "corner office benefits for staff", "corner office benefit for all staff", "corner office benefits for all staff", "corner\u2014office benefit", "corner office\u2014benefit", "corner\u2014office benefits", "corner office\u2014benefits", "corner\u2013office benefits", "corner office\u2013benefits", "corner office-benefits", "corner-office-benefits", "corner office-benefits program", "corner-office benefits program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("corner office benefit.").must).toEqual(onlySql);
  expect(post("corner  office benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("event planning").must).toEqual([...onlySql, { skill: "event_planning", level: 2 }]);
  expect(post("facilities management").must).toEqual([...onlySql, { skill: "facilities_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

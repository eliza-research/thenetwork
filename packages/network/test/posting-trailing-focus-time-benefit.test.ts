import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["focus time benefit", "focus time benefit program", "focus time provided benefit", "focus time allowance benefit", "focus time stipend benefit", "focus time coverage benefit", "focus time perk benefit program", "focus time access benefit program", "focus time benefit provided", "employee focus time benefit", "focus time benefit program provided", "focus time benefits", "focus time benefit included", "focus time benefit package", "includes focus time benefit", "free focus time benefit", "focus time benefit-program", "focus-time benefit-program", "focus time benefit plan", "focus time benefit offered", "focus time benefits program", "focus time-benefit", "focus-time benefit", "focus-time-benefit", "focus time-benefit program", "focus time benefits package", "employee focus time benefits", "focus time benefits included", "focus-time benefits", "focus time benefits plan", "focus time benefits offered", "includes focus time benefits", "free focus time benefits", "a focus time benefit", "the focus time benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["(focus time benefit)", "focus time benefit?", "focus time benefit:", "focus time benefits program provided", "focus\u2013time benefit", "a focus time benefits", "the focus time benefits", "free focus time benefits program", "includes focus time benefit program", "free focus time benefit program", "focus time benefit available", "focus time benefits available", "employee focus time benefits program", "our focus time benefit", "with focus time benefit", "focus time\u2013benefit", "focus time benefit for employees", "focus time benefits for employees", "focus time benefit for all employees", "focus time benefits for all employees", "focus time benefit for staff", "focus time benefits for staff", "focus time benefit for all staff", "focus time benefits for all staff", "focus\u2014time benefit", "focus time\u2014benefit", "focus\u2014time benefits", "focus time\u2014benefits", "focus\u2013time benefits", "focus time\u2013benefits", "focus time-benefits", "focus-time-benefits", "focus time-benefits program", "focus-time benefits program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("focus time benefit.").must).toEqual(onlySql);
  expect(post("focus  time benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("event planning").must).toEqual([...onlySql, { skill: "event_planning", level: 2 }]);
  expect(post("facilities management").must).toEqual([...onlySql, { skill: "facilities_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

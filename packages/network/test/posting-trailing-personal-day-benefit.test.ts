import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["personal day benefit", "personal day benefit program", "personal day provided benefit", "personal day allowance benefit", "personal day stipend benefit", "personal day coverage benefit", "personal day perk benefit program", "personal day access benefit program", "personal day benefit provided", "employee personal day benefit", "personal day benefit program provided", "personal day benefits", "personal day benefit included", "personal day benefit package", "includes personal day benefit", "free personal day benefit", "personal day benefit-program", "personal-day benefit-program", "personal day benefit plan", "personal day benefit offered", "personal day benefits program", "personal day-benefit", "personal-day benefit", "personal-day-benefit", "personal day-benefit program", "personal day benefits package", "employee personal day benefits", "personal day benefits included", "personal-day benefits", "personal day benefits plan", "personal day benefits offered", "includes personal day benefits", "free personal day benefits", "a personal day benefit", "the personal day benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["(personal day benefit)", "personal day benefit?", "personal day benefit:", "personal day benefits program provided", "personal\u2013day benefit", "a personal day benefits", "the personal day benefits", "free personal day benefits program", "includes personal day benefit program", "free personal day benefit program", "personal day benefit available", "personal day benefits available", "employee personal day benefits program", "our personal day benefit", "with personal day benefit", "personal day\u2013benefit", "personal day benefit for employees", "personal day benefits for employees", "personal day benefit for all employees", "personal day benefits for all employees", "personal day benefit for staff", "personal day benefits for staff", "personal day benefit for all staff", "personal day benefits for all staff", "personal\u2014day benefit", "personal day\u2014benefit", "personal\u2014day benefits", "personal day\u2014benefits", "personal\u2013day benefits", "personal day\u2013benefits", "personal day-benefits", "personal-day-benefits", "personal day-benefits program", "personal-day benefits program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("personal day benefit.").must).toEqual(onlySql);
  expect(post("personal  day benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("event planning").must).toEqual([...onlySql, { skill: "event_planning", level: 2 }]);
  expect(post("facilities management").must).toEqual([...onlySql, { skill: "facilities_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

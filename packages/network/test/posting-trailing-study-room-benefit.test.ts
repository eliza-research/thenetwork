import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["study room benefit", "study room benefit program", "study room provided benefit", "study room allowance benefit", "study room stipend benefit", "study room coverage benefit", "study room perk benefit program", "study room access benefit program", "study room benefit provided", "employee study room benefit", "study room benefit program provided", "study room benefits", "study room benefit included", "study room benefit package", "includes study room benefit", "free study room benefit", "study room benefit-program", "study-room benefit-program", "study room benefit plan", "study room benefit offered", "study room benefits program", "study room-benefit", "study-room benefit", "study-room-benefit", "study room-benefit program", "study room benefits package", "employee study room benefits", "study room benefits included", "study-room benefits", "study room benefits plan", "study room benefits offered", "includes study room benefits", "free study room benefits", "a study room benefit", "the study room benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["(study room benefit)", "study room benefit?", "study room benefit:", "study room benefits program provided", "study\u2013room benefit", "a study room benefits", "the study room benefits", "free study room benefits program", "includes study room benefit program", "free study room benefit program", "study room benefit available", "study room benefits available", "employee study room benefits program", "our study room benefit", "with study room benefit", "study room\u2013benefit", "study room benefit for employees", "study room benefits for employees", "study room benefit for all employees", "study room benefits for all employees", "study room benefit for staff", "study room benefits for staff", "study room benefit for all staff", "study room benefits for all staff", "study\u2014room benefit", "study room\u2014benefit", "study\u2014room benefits", "study room\u2014benefits", "study\u2013room benefits", "study room\u2013benefits", "study room-benefits", "study-room-benefits", "study room-benefits program", "study-room benefits program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("study room benefit.").must).toEqual(onlySql);
  expect(post("study  room benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("event planning").must).toEqual([...onlySql, { skill: "event_planning", level: 2 }]);
  expect(post("facilities management").must).toEqual([...onlySql, { skill: "facilities_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["reading room benefit", "reading room benefit program", "reading room provided benefit", "reading room allowance benefit", "reading room stipend benefit", "reading room coverage benefit", "reading room perk benefit program", "reading room access benefit program", "reading room benefit provided", "employee reading room benefit", "reading room benefit program provided", "reading room benefits", "reading room benefit included", "reading room benefit package", "includes reading room benefit", "free reading room benefit", "reading room benefit-program", "reading-room benefit-program", "reading room benefit plan", "reading room benefit offered", "reading room benefits program", "reading room-benefit", "reading-room benefit", "reading-room-benefit", "reading room-benefit program", "reading room benefits package", "employee reading room benefits", "reading room benefits included", "reading-room benefits", "reading room benefits plan", "reading room benefits offered", "includes reading room benefits", "free reading room benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["a reading room benefit", "the reading room benefit", "(reading room benefit)", "reading room benefit?", "reading room benefit:", "reading room benefits program provided", "reading\u2013room benefit", "a reading room benefits", "the reading room benefits", "free reading room benefits program", "includes reading room benefit program", "free reading room benefit program", "reading room benefit available", "reading room benefits available", "employee reading room benefits program", "our reading room benefit", "with reading room benefit", "reading room\u2013benefit", "reading room benefit for employees", "reading room benefits for employees", "reading room benefit for all employees", "reading room benefits for all employees", "reading room benefit for staff", "reading room benefits for staff", "reading room benefit for all staff", "reading room benefits for all staff", "reading\u2014room benefit", "reading room\u2014benefit", "reading\u2014room benefits", "reading room\u2014benefits", "reading\u2013room benefits", "reading room\u2013benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("reading room benefit.").must).toEqual(onlySql);
  expect(post("reading  room benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("event planning").must).toEqual([...onlySql, { skill: "event_planning", level: 2 }]);
  expect(post("facilities management").must).toEqual([...onlySql, { skill: "facilities_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["shower room benefit", "shower room benefit program", "shower room provided benefit", "shower room allowance benefit", "shower room stipend benefit", "shower room coverage benefit", "shower room perk benefit program", "shower room access benefit program", "shower room benefit provided", "employee shower room benefit", "shower room benefit program provided", "shower room benefits", "shower room benefit included", "shower room benefit package", "includes shower room benefit", "free shower room benefit", "shower room benefit-program", "shower-room benefit-program", "shower room benefit plan", "shower room benefit offered", "shower room benefits program", "shower room-benefit", "shower-room benefit", "shower-room-benefit", "shower room-benefit program", "shower room benefits package"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["employee shower room benefits", "shower room benefits included", "shower-room benefits", "shower room benefits plan", "shower room benefits offered", "includes shower room benefits", "free shower room benefits", "a shower room benefit", "the shower room benefit", "(shower room benefit)", "shower room benefit?", "shower room benefit:", "shower room benefits program provided", "shower\u2013room benefit", "a shower room benefits", "the shower room benefits", "free shower room benefits program", "includes shower room benefit program", "free shower room benefit program", "shower room benefit available", "shower room benefits available", "employee shower room benefits program", "our shower room benefit", "with shower room benefit", "shower room\u2013benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("shower room benefit.").must).toEqual(onlySql);
  expect(post("shower  room benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("event planning").must).toEqual([...onlySql, { skill: "event_planning", level: 2 }]);
  expect(post("facilities management").must).toEqual([...onlySql, { skill: "facilities_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["recreation room benefit", "recreation room benefit program", "recreation room provided benefit", "recreation room allowance benefit", "recreation room stipend benefit", "recreation room coverage benefit", "recreation room perk benefit program", "recreation room access benefit program", "recreation room benefit provided", "employee recreation room benefit", "recreation room benefit program provided", "recreation room benefits", "recreation room benefit included", "recreation room benefit package", "includes recreation room benefit", "free recreation room benefit", "recreation room benefit-program", "recreation-room benefit-program", "recreation room benefit plan", "recreation room benefit offered", "recreation room benefits program", "recreation room-benefit", "recreation-room benefit", "recreation-room-benefit", "recreation room-benefit program", "recreation room benefits package", "employee recreation room benefits", "recreation room benefits included", "recreation-room benefits", "recreation room benefits plan", "recreation room benefits offered"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["includes recreation room benefits", "free recreation room benefits", "a recreation room benefit", "the recreation room benefit", "(recreation room benefit)", "recreation room benefit?", "recreation room benefit:", "recreation\u2013room benefit", "a recreation room benefits", "the recreation room benefits", "free recreation room benefits program", "includes recreation room benefit program", "free recreation room benefit program", "recreation room benefit available", "recreation room benefits available", "our recreation room benefit", "with recreation room benefit", "recreation room\u2013benefit", "recreation room benefit for employees", "recreation room benefits for employees", "recreation room benefit for staff", "recreation room benefits for staff", "recreation room benefit for all staff", "recreation room benefits for all staff", "recreation\u2014room benefit", "recreation room\u2014benefit", "recreation\u2014room benefits", "recreation room\u2014benefits", "recreation\u2013room benefits", "recreation room\u2013benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("recreation room benefit.").must).toEqual(onlySql);
  expect(post("recreation  room benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("recruiting coordination").must).toEqual([...onlySql, { skill: "recruiting_coordination", level: 2 }]);
  expect(post("community outreach").must).toEqual([...onlySql, { skill: "community_outreach", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

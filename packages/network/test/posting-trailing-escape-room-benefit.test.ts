import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["escape room benefit", "escape room benefit program", "escape room provided benefit", "escape room allowance benefit", "escape room stipend benefit", "escape room coverage benefit", "escape room perk benefit program", "escape room access benefit program", "escape room benefit provided", "employee escape room benefit", "escape room benefit program provided", "escape room benefits", "escape room benefit included", "escape room benefit package", "includes escape room benefit", "free escape room benefit", "escape room benefit-program", "escape-room benefit-program", "escape room benefit plan", "escape room benefit offered", "escape room benefits program", "escape room-benefit", "escape-room benefit", "escape-room-benefit", "escape room-benefit program", "escape room benefits package", "employee escape room benefits", "escape room benefits included", "escape-room benefits", "escape room benefits plan", "escape room benefits offered", "includes escape room benefits", "free escape room benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["a escape room benefit", "the escape room benefit", "(escape room benefit)", "escape room benefit?", "escape room benefit:", "escape room benefits program provided", "escape\u2013room benefit", "a escape room benefits", "the escape room benefits", "free escape room benefits program", "includes escape room benefit program", "free escape room benefit program", "escape room benefit available", "escape room benefits available", "employee escape room benefits program", "our escape room benefit", "with escape room benefit", "escape room\u2013benefit", "escape room benefit for employees", "escape room benefits for employees", "escape room benefit for all employees", "escape room benefits for all employees", "escape room benefit for staff", "escape room benefits for staff", "escape room benefit for all staff", "escape room benefits for all staff", "escape\u2014room benefit", "escape room\u2014benefit", "escape\u2014room benefits", "escape room\u2014benefits", "escape\u2013room benefits", "escape room\u2013benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("escape room benefit.").must).toEqual(onlySql);
  expect(post("escape  room benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("recruiting coordination").must).toEqual([...onlySql, { skill: "recruiting_coordination", level: 2 }]);
  expect(post("community outreach").must).toEqual([...onlySql, { skill: "community_outreach", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

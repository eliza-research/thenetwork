import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["conference room benefit", "conference room benefit program", "conference room provided benefit", "conference room allowance benefit", "conference room stipend benefit", "conference room coverage benefit", "conference room perk benefit program", "conference room access benefit program", "conference room benefit provided", "employee conference room benefit", "conference room benefit program provided", "conference room benefits", "conference room benefit included"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["conference-room benefit", "conference-room benefit program", "conference room benefit package", "includes conference room benefit", "free conference room benefit", "conference room benefit-program", "conference-room benefit-program", "conference room-benefit", "conference-room-benefit", "conference room-benefit program", "conference room benefit plan", "conference room benefit offered", "conference room benefits program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("conference room benefit.").must).toEqual(onlySql);
  expect(post("conference  room benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("event planning").must).toEqual([...onlySql, { skill: "event_planning", level: 2 }]);
  expect(post("facilities management").must).toEqual([...onlySql, { skill: "facilities_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

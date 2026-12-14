import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["meditation room benefit", "meditation room benefit program", "meditation room provided benefit", "meditation room allowance benefit", "meditation room stipend benefit", "meditation room coverage benefit", "meditation room perk benefit program", "meditation room access benefit program", "meditation room benefit provided", "employee meditation room benefit", "meditation room benefit program provided", "meditation room benefits", "meditation room benefit included"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["meditation-room benefit", "meditation-room benefit program", "meditation room benefit package", "includes meditation room benefit", "free meditation room benefit", "meditation room benefit-program", "meditation-room benefit-program", "meditation room-benefit", "meditation-room-benefit", "meditation room-benefit program", "meditation room benefit plan", "meditation room benefit offered", "meditation room benefits program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("meditation room benefit.").must).toEqual(onlySql);
  expect(post("meditation  room benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("event planning").must).toEqual([...onlySql, { skill: "event_planning", level: 2 }]);
  expect(post("facilities management").must).toEqual([...onlySql, { skill: "facilities_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

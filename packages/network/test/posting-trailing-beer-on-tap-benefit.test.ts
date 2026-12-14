import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["beer on tap benefit", "beer on tap benefit program", "beer on tap provided benefit", "beer on tap allowance benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["beer on tap stipend benefit", "beer on tap coverage benefit", "beer on tap perk benefit program", "beer on tap access benefit program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("review follow-up variants", () => {
  for (const tail of ["beer on tap benefits", "beer on tap benefit included", "beer on tap benefit provided", "employee beer on tap benefit", "beer on tap benefit program provided", "beer-on-tap benefit", "beer on tap benefit."]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("adjacent real skills survive", () => {
  expect(post("hospitality management").must).toEqual([...onlySql, { skill: "hospitality_management", level: 2 }]);
  expect(post("event planning").must).toEqual([...onlySql, { skill: "event_planning", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

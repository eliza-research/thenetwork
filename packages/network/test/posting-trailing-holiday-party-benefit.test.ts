import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["holiday party benefit", "holiday party benefit program", "holiday party provided benefit", "holiday party allowance benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["holiday party stipend benefit", "holiday party coverage benefit", "holiday party perk benefit program", "holiday party access benefit program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("review follow-up variants", () => {
  for (const tail of ["holiday party benefits", "holiday party benefit included", "holiday party benefit provided", "employee holiday party benefit", "holiday party benefit program provided", "holiday-party benefit", "annual holiday party benefit", "holiday party benefit."]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("adjacent real skills survive", () => {
  expect(post("event planning").must).toEqual([...onlySql, { skill: "event_planning", level: 2 }]);
  expect(post("hospitality management").must).toEqual([...onlySql, { skill: "hospitality_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

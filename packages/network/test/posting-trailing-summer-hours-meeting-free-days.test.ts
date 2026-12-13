import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["summer hours", "meeting-free days", "no-meeting days", "focus fridays", "early friday dismissal", "meeting free friday"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["meeting-free day", "focus friday"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("adjacent real skills survive", () => {
  expect(post("meeting facilitation").must).toEqual([...onlySql, { skill: "meeting_facilitation", level: 2 }]);
  expect(post("summer programming").must).toEqual([...onlySql, { skill: "summer_programming", level: 2 }]);
  expect(post("focus groups").must).toEqual([...onlySql, { skill: "focus_groups", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

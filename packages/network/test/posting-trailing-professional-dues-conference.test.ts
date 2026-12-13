import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["professional dues", "association dues", "membership dues", "professional memberships", "professional association membership", "conference attendance"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["annual conference attendance"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("adjacent real skills survive", () => {
  expect(post("conference planning").must).toEqual([...onlySql, { skill: "conference_planning", level: 2 }]);
  expect(post("membership management").must).toEqual([...onlySql, { skill: "membership_management", level: 2 }]);
  expect(post("association management").must).toEqual([...onlySql, { skill: "association_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["job-sharing", "job sharing program", "returnship", "returnship program", "return-to-work program", "job-sharing opportunities"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["job sharing available", "return to work program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("reviewer-flagged trailing clause forms are not must-have skills", () => {
  for (const tail of ["return-to-work", "return-to-work opportunities", "returnship opportunities", "job-share", "job share", "job-share program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("adjacent real skills survive", () => {
  expect(post("workforce planning").must).toEqual([...onlySql, { skill: "workforce_planning", level: 2 }]);
  expect(post("return to work coordination").must).toEqual([...onlySql, { skill: "return_to_work_coordination", level: 2 }]);
  expect(post("schedule planning").must).toEqual([...onlySql, { skill: "schedule_planning", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

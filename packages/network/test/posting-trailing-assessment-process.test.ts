import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["phone screen", "phone screening", "take-home assignment", "work sample required", "writing sample required"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["panel interview", "onsite interview", "video interview", "hiring manager interview", "final round interview", "coding challenge"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("adjacent real skills survive", () => {
  expect(post("interview coaching").must).toEqual([...onlySql, { skill: "interview_coaching", level: 2 }]);
  expect(post("technical writing").must).toEqual([...onlySql, { skill: "technical_writing", level: 2 }]);
  expect(post("panel facilitation").must).toEqual([...onlySql, { skill: "panel_facilitation", level: 2 }]);
  expect(post("phone screening software").must).toEqual([...onlySql, { skill: "phone_screening_software", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

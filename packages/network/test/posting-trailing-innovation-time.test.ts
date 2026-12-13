import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["innovation time", "hack time", "open-source time", "side-project time", "personal project time", "20% time"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["10% time", "open source time"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("reviewer-flagged trailing clause forms are not must-have skills", () => {
  for (const tail of ["innovation days", "hack days", "open-source days", "side project days", "hack week", "20 percent time"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("adjacent real skills survive", () => {
  expect(post("open source development").must).toEqual([...onlySql, { skill: "open_source_development", level: 2 }]);
  expect(post("innovation management").must).toEqual([...onlySql, { skill: "innovation_management", level: 2 }]);
  expect(post("innovation strategy").must).toEqual([...onlySql, { skill: "innovation_strategy", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

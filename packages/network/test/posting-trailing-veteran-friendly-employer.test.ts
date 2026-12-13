import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["veteran-friendly employer", "military friendly workplace", "veteran-friendly", "veteran-owned company", "military-spouse-friendly", "veteran owned business"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["military-friendly employer", "veteran-friendly company"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("reviewer-flagged trailing clause forms are not must-have skills", () => {
  for (const tail of ["veteran-owned employer", "military-spouse-friendly employer", "military-spouse-friendly workplace", "veteran friendly environment"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("adjacent real skills survive", () => {
  expect(post("veteran outreach").must).toEqual([...onlySql, { skill: "veteran_outreach", level: 2 }]);
  expect(post("military logistics").must).toEqual([...onlySql, { skill: "military_logistics", level: 2 }]);
  expect(post("veteran services").must).toEqual([...onlySql, { skill: "veteran_services", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

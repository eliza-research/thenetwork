import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["first aid training provided", "cpr training provided", "first aid certification provided", "cpr certification provided"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["first aid provided", "aed certification provided", "first aid course provided", "cpr course provided"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("adjacent real skills survive", () => {
  expect(post("emergency response").must).toEqual([...onlySql, { skill: "emergency_response", level: 2 }]);
  expect(post("patient care").must).toEqual([...onlySql, { skill: "patient_care", level: 2 }]);
  expect(post("clinical assessment").must).toEqual([...onlySql, { skill: "clinical_assessment", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

test("review follow-up forms", () => {
  for (const tail of ["cpr training provided", "aed certification provided"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
  expect(post("first aid training").must).toEqual([...onlySql, { skill: "first_aid_training", level: 2 }]);
  expect(post("cpr training").must).toEqual([...onlySql, { skill: "cpr_training", level: 2 }]);
  expect(post("first aid course").must).toEqual([...onlySql, { skill: "first_aid_course", level: 2 }]);
});

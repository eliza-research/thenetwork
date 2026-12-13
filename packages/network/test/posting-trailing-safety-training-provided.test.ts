import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["safety training provided", "osha training provided", "forklift certification provided", "osha certification provided"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["safety certification provided", "workplace safety training provided", "hazmat training provided", "safety training program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("adjacent real skills survive", () => {
  expect(post("safety inspections").must).toEqual([...onlySql, { skill: "safety_inspections", level: 2 }]);
  expect(post("hazard assessment").must).toEqual([...onlySql, { skill: "hazard_assessment", level: 2 }]);
  expect(post("risk assessment").must).toEqual([...onlySql, { skill: "risk_assessment", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

test("review follow-up forms", () => {
  for (const tail of ["osha training provided", "workplace safety training provided"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
  expect(post("safety training").must).toEqual([...onlySql, { skill: "safety_training", level: 2 }]);
  expect(post("osha training").must).toEqual([...onlySql, { skill: "osha_training", level: 2 }]);
  expect(post("workplace safety training").must).toEqual([...onlySql, { skill: "workplace_safety_training", level: 2 }]);
});

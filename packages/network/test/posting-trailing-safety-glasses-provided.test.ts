import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["safety glasses", "safety glasses provided", "safety equipment provided", "safety gear provided", "safety boots provided", "hard hat provided"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["gloves provided", "safety glasses benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("adjacent real skills survive", () => {
  expect(post("safety inspections").must).toEqual([...onlySql, { skill: "safety_inspections", level: 2 }]);
  expect(post("osha compliance").must).toEqual([...onlySql, { skill: "osha_compliance", level: 2 }]);
  expect(post("hazard assessment").must).toEqual([...onlySql, { skill: "hazard_assessment", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

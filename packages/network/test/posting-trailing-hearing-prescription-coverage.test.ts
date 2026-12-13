import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["hearing benefit", "hearing aid coverage", "orthodontia coverage", "orthodontic coverage", "hearing coverage", "prescription coverage"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["prescription drug coverage", "pharmacy benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("adjacent real skills survive", () => {
  expect(post("hearing services").must).toEqual([...onlySql, { skill: "hearing_services", level: 2 }]);
  expect(post("pharmacy operations").must).toEqual([...onlySql, { skill: "pharmacy_operations", level: 2 }]);
  expect(post("prescription processing").must).toEqual([...onlySql, { skill: "prescription_processing", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

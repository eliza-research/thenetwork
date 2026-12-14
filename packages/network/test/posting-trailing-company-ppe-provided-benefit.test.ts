import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["company ppe provided benefit", "company ppe provided benefit program", "company ppe provided provided benefit", "company ppe provided allowance benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["company ppe provided stipend benefit", "company ppe provided coverage benefit", "company ppe provided benefit provided", "employee company ppe provided benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("review follow-up variants", () => {
  for (const tail of ["company ppe benefit", "company ppe provided benefits", "company-ppe-provided benefit", "company ppe provided benefit."]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("adjacent real skills survive", () => {
  expect(post("safety inspection").must).toEqual([...onlySql, { skill: "safety_inspection", level: 2 }]);
  expect(post("hazard assessment").must).toEqual([...onlySql, { skill: "hazard_assessment", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

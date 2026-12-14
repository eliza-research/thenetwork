import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["roadside assistance benefit", "roadside assistance benefit program", "roadside assistance provided benefit", "roadside assistance allowance benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["roadside assistance stipend benefit", "roadside assistance coverage benefit", "roadside assistance perk benefit program", "roadside assistance benefit provided"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("review follow-up variants", () => {
  for (const tail of ["roadside assistance benefits", "roadside assistance benefit included", "employee roadside assistance benefit", "roadside-assistance benefit", "roadside assistance benefit."]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("adjacent real skills survive", () => {
  expect(post("fleet management").must).toEqual([...onlySql, { skill: "fleet_management", level: 2 }]);
  expect(post("vehicle maintenance").must).toEqual([...onlySql, { skill: "vehicle_maintenance", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

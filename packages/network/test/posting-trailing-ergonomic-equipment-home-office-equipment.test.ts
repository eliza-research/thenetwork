import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["ergonomic chair", "ergonomic desk", "home office equipment", "home office allowance", "equipment allowance", "desk setup stipend"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["ergonomic equipment", "desk setup allowance"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("adjacent real skills survive", () => {
  expect(post("ergonomic assessment").must).toEqual([...onlySql, { skill: "ergonomic_assessment", level: 2 }]);
  expect(post("equipment maintenance").must).toEqual([...onlySql, { skill: "equipment_maintenance", level: 2 }]);
  expect(post("help desk").must).toEqual([...onlySql, { skill: "help_desk", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

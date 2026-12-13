import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["desk stipend", "chair stipend", "monitor allowance", "keyboard stipend", "desk allowance", "chair allowance"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["headphones provided", "macbook provided"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("adjacent real skills survive", () => {
  expect(post("help desk").must).toEqual([...onlySql, { skill: "help_desk", level: 2 }]);
  expect(post("furniture design").must).toEqual([...onlySql, { skill: "furniture_design", level: 2 }]);
  expect(post("hardware troubleshooting").must).toEqual([...onlySql, { skill: "hardware_troubleshooting", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

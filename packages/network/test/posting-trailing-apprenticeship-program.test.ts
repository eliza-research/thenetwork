import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["apprenticeship program", "paid apprenticeship", "registered apprenticeship", "apprenticeship opportunities", "apprenticeship training program", "apprenticeship program available"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["apprenticeship"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("adjacent real skills survive", () => {
  expect(post("apprenticeship management").must).toEqual([...onlySql, { skill: "apprenticeship_management", level: 2 }]);
  expect(post("training coordination").must).toEqual([...onlySql, { skill: "training_coordination", level: 2 }]);
  expect(post("program management").must).toEqual([...onlySql, { skill: "program_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

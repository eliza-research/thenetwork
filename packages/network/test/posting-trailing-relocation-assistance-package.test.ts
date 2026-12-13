import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["relocation assistance", "relocation package", "relocation benefit", "relocation benefits", "relocation support", "relocation assistance program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["relocation package benefit", "relocation assistance benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("adjacent real skills survive", () => {
  expect(post("relocation services").must).toEqual([...onlySql, { skill: "relocation_services", level: 2 }]);
  expect(post("moving services").must).toEqual([...onlySql, { skill: "moving_services", level: 2 }]);
  expect(post("logistics coordination").must).toEqual([...onlySql, { skill: "logistics_coordination", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

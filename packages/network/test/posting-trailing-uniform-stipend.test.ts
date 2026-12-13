import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["uniform stipend", "uniform stipends", "monthly uniform stipend", "uniform stipend program", "uniforms provided", "free uniform"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["free uniforms", "uniform stipend benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("adjacent real skills survive", () => {
  expect(post("uniform sales").must).toEqual([...onlySql, { skill: "uniform_sales", level: 2 }]);
  expect(post("textile design").must).toEqual([...onlySql, { skill: "textile_design", level: 2 }]);
  expect(post("garment production").must).toEqual([...onlySql, { skill: "garment_production", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

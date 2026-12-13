import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["immigration sponsorship", "work visa sponsorship", "work visa sponsorship available", "immigration assistance", "green card sponsorship", "immigration sponsorship available"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["visa sponsorship program", "immigration sponsorship program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("adjacent real skills survive", () => {
  expect(post("visa processing").must).toEqual([...onlySql, { skill: "visa_processing", level: 2 }]);
  expect(post("immigration law").must).toEqual([...onlySql, { skill: "immigration_law", level: 2 }]);
  expect(post("sponsorship sales").must).toEqual([...onlySql, { skill: "sponsorship_sales", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

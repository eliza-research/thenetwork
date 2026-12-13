import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["house cleaning benefit", "home cleaning benefit", "cleaning service benefit", "housekeeping benefit", "home cleaning stipend", "house cleaning stipend"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["home cleaning allowance", "house cleaning allowance"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("adjacent real skills survive", () => {
  expect(post("house cleaning").must).toEqual([...onlySql, { skill: "house_cleaning", level: 2 }]);
  expect(post("housekeeping services").must).toEqual([...onlySql, { skill: "housekeeping_services", level: 2 }]);
  expect(post("cleaning services").must).toEqual([...onlySql, { skill: "cleaning_services", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

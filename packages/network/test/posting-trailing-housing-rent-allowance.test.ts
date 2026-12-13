import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["housing allowance", "rent allowance", "rental allowance", "rent stipend", "rental stipend", "housing assistance"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["rent assistance", "housing benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("adjacent real skills survive", () => {
  expect(post("housing services").must).toEqual([...onlySql, { skill: "housing_services", level: 2 }]);
  expect(post("rental management").must).toEqual([...onlySql, { skill: "rental_management", level: 2 }]);
  expect(post("housing policy").must).toEqual([...onlySql, { skill: "housing_policy", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

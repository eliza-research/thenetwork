import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["moving allowance", "moving expenses", "relocation reimbursement", "moving expenses covered", "relocation expenses", "temporary housing"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["house hunting trip", "house-hunting assistance"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("adjacent real skills survive", () => {
  expect(post("moving logistics").must).toEqual([...onlySql, { skill: "moving_logistics", level: 2 }]);
  expect(post("relocation coordination").must).toEqual([...onlySql, { skill: "relocation_coordination", level: 2 }]);
  expect(post("housing services").must).toEqual([...onlySql, { skill: "housing_services", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

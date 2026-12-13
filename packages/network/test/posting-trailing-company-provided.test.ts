import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["company car", "company vehicle", "company phone", "company laptop provided", "cell phone provided", "laptop provided", "company car provided", "a company car"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["housing provided", "meals provided", "free meals", "employee housing", "on-site housing", "relocation bonus", "free housing"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("adjacent real skills survive", () => {
  expect(post("fleet management").must).toEqual([...onlySql, { skill: "fleet_management", level: 2 }]);
  expect(post("meal planning").must).toEqual([...onlySql, { skill: "meal_planning", level: 2 }]);
  expect(post("housing management").must).toEqual([...onlySql, { skill: "housing_management", level: 2 }]);
  expect(post("relocation coordination").must).toEqual([...onlySql, { skill: "relocation_coordination", level: 2 }]);
  expect(post("phone support").must).toEqual([...onlySql, { skill: "phone_support", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["ergonomic workstation", "ergonomic setup", "ergonomic desk", "sit-stand desk"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["sit stand desk", "adjustable desk", "adjustable workstation", "height-adjustable desk"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("adjacent real skills survive", () => {
  expect(post("workplace ergonomics").must).toEqual([...onlySql, { skill: "workplace_ergonomics", level: 2 }]);
  expect(post("facilities management").must).toEqual([...onlySql, { skill: "facilities_management", level: 2 }]);
  expect(post("office design").must).toEqual([...onlySql, { skill: "office_design", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

test("review follow-up forms", () => {
  for (const tail of ["ergonomic desk"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
  expect(post("ergonomic assessment").must).toEqual([...onlySql, { skill: "ergonomic_assessment", level: 2 }]);
});

import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["ability to lift 50 lbs", "must lift 50 lbs", "lift up to 50 pounds", "standing for long periods", "ability to stand for long periods"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["frequent bending", "repetitive motion", "climb ladders", "ability to climb stairs"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("adjacent real skills survive", () => {
  expect(post("weightlifting").must).toEqual([...onlySql, { skill: "weightlifting", level: 2 }]);
  expect(post("ladder safety").must).toEqual([...onlySql, { skill: "ladder_safety", level: 2 }]);
  expect(post("repetitive motion injury prevention").must).toEqual([...onlySql, { skill: "repetitive_motion_injury_prevention", level: 2 }]);
  expect(post("sheet metal bending").must).toEqual([...onlySql, { skill: "sheet_metal_bending", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

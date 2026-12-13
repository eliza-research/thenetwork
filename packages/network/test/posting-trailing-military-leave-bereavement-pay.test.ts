import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["military leave", "paid military leave", "bereavement pay", "jury duty pay", "paid jury duty", "military leave pay"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["military duty leave", "reserve duty leave"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("adjacent real skills survive", () => {
  expect(post("military logistics").must).toEqual([...onlySql, { skill: "military_logistics", level: 2 }]);
  expect(post("jury selection").must).toEqual([...onlySql, { skill: "jury_selection", level: 2 }]);
  expect(post("bereavement counseling").must).toEqual([...onlySql, { skill: "bereavement_counseling", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

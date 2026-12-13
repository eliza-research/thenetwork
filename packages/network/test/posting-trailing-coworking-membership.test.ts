import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["coworking membership", "coworking access", "coworking pass", "coworking space membership", "wework membership", "coworking memberships"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["coworking passes"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("adjacent real skills survive", () => {
  expect(post("coworking management").must).toEqual([...onlySql, { skill: "coworking_management", level: 2 }]);
  expect(post("workspace design").must).toEqual([...onlySql, { skill: "workspace_design", level: 2 }]);
  expect(post("office management").must).toEqual([...onlySql, { skill: "office_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

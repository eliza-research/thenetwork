import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["cooking class benefit", "cooking class benefit program", "cooking class provided benefit", "cooking class allowance benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["cooking class stipend benefit", "cooking class coverage benefit", "cooking class perk benefit program", "cooking class access benefit program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("review follow-up variants", () => {
  for (const tail of ["cooking class benefits", "cooking class benefit included", "cooking class benefit provided", "employee cooking class benefit", "cooking class benefit program provided", "cooking-class benefit", "cooking class benefit."]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("adjacent real skills survive", () => {
  expect(post("culinary instruction").must).toEqual([...onlySql, { skill: "culinary_instruction", level: 2 }]);
  expect(post("menu planning").must).toEqual([...onlySql, { skill: "menu_planning", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

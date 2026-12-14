import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["pilates class benefit", "pilates class benefit program", "pilates class provided benefit", "pilates class allowance benefit", "pilates class stipend benefit", "pilates class coverage benefit", "pilates class perk benefit program", "pilates class access benefit program", "pilates class benefit provided", "employee pilates class benefit", "pilates class benefit program provided", "pilates class benefits", "pilates class benefit included"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["pilates-class benefit", "pilates-class benefit program", "pilates class benefit package", "includes pilates class benefit", "free pilates class benefit", "pilates class benefit-program", "pilates-class benefit-program", "pilates class-benefit", "pilates-class-benefit", "pilates class-benefit program", "pilates class benefit plan", "pilates class benefit offered", "pilates class benefits program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("pilates class benefit.").must).toEqual(onlySql);
  expect(post("pilates  class benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("fitness coaching").must).toEqual([...onlySql, { skill: "fitness_coaching", level: 2 }]);
  expect(post("wellness coaching").must).toEqual([...onlySql, { skill: "wellness_coaching", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

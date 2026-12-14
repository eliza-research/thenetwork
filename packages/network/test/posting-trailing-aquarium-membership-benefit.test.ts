import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["aquarium membership benefit", "aquarium membership benefit program", "aquarium membership provided benefit", "aquarium membership allowance benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["aquarium membership stipend benefit", "aquarium membership coverage benefit", "aquarium membership perk benefit program", "aquarium membership benefit provided"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("review follow-up variants", () => {
  for (const tail of ["aquarium membership benefits", "aquarium membership benefit included", "employee aquarium membership benefit", "aquarium-membership benefit", "aquarium membership benefit."]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("adjacent real skills survive", () => {
  expect(post("marine biology").must).toEqual([...onlySql, { skill: "marine_biology", level: 2 }]);
  expect(post("event planning").must).toEqual([...onlySql, { skill: "event_planning", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

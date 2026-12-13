import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["onsite gym", "on-site gym", "catered lunch", "catered meals", "standing desks", "bike parking", "shower facilities"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["happy hours", "team lunches", "game room", "ping pong table", "nap room", "wellness room", "rooftop deck", "snack bar"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("adjacent real skills survive", () => {
  expect(post("gym management").must).toEqual([...onlySql, { skill: "gym_management", level: 2 }]);
  expect(post("catering management").must).toEqual([...onlySql, { skill: "catering_management", level: 2 }]);
  expect(post("bike repair").must).toEqual([...onlySql, { skill: "bike_repair", level: 2 }]);
  expect(post("happy hour promotion").must).toEqual([...onlySql, { skill: "happy_hour_promotion", level: 2 }]);
  expect(post("kitchen management").must).toEqual([...onlySql, { skill: "kitchen_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

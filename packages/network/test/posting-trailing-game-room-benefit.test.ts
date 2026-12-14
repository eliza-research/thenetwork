import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["game room benefit", "game room benefit program", "game room provided benefit", "game room allowance benefit", "game room stipend benefit", "game room coverage benefit", "game room perk benefit program", "game room access benefit program", "game room benefit provided", "employee game room benefit", "game room benefit program provided", "game room benefits", "game room benefit included"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["game-room benefit", "game-room benefit program", "game room benefit package", "includes game room benefit", "free game room benefit", "game room benefit-program", "game-room benefit-program", "game room-benefit", "game-room-benefit", "game room-benefit program", "game room benefit plan", "game room benefit offered", "game room benefits program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("game room benefit.").must).toEqual(onlySql);
  expect(post("game  room benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("event planning").must).toEqual([...onlySql, { skill: "event_planning", level: 2 }]);
  expect(post("facilities management").must).toEqual([...onlySql, { skill: "facilities_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

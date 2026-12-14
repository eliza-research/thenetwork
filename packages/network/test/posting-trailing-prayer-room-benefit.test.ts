import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["prayer room benefit", "prayer room benefit program", "prayer room provided benefit", "prayer room allowance benefit", "prayer room stipend benefit", "prayer room coverage benefit", "prayer room perk benefit program", "prayer room access benefit program", "prayer room benefit provided", "employee prayer room benefit", "prayer room benefit program provided", "prayer room benefits", "prayer room benefit included"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["prayer-room benefit", "prayer-room benefit program", "prayer room benefit package", "includes prayer room benefit", "free prayer room benefit", "prayer room benefit-program", "prayer-room benefit-program", "prayer room-benefit", "prayer-room-benefit", "prayer room-benefit program", "prayer room benefit plan", "prayer room benefit offered", "prayer room benefits program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("prayer room benefit.").must).toEqual(onlySql);
  expect(post("prayer  room benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("event planning").must).toEqual([...onlySql, { skill: "event_planning", level: 2 }]);
  expect(post("facilities management").must).toEqual([...onlySql, { skill: "facilities_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["music streaming benefit", "music streaming benefit program", "music streaming provided benefit", "music streaming allowance benefit", "music streaming stipend benefit", "music streaming coverage benefit", "music streaming perk benefit program", "music streaming access benefit program", "music streaming benefit provided", "employee music streaming benefit", "music streaming benefit program provided", "music streaming benefits", "music streaming benefit included"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["music-streaming benefit", "music-streaming benefit program", "music streaming benefit package", "includes music streaming benefit", "free music streaming benefit", "music streaming benefit-program", "music-streaming benefit-program", "music streaming-benefit", "music-streaming-benefit", "music streaming-benefit program", "music streaming benefit plan", "music streaming benefit offered", "music streaming benefits program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("music streaming benefit.").must).toEqual(onlySql);
  expect(post("music  streaming benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("device management").must).toEqual([...onlySql, { skill: "device_management", level: 2 }]);
  expect(post("inventory management").must).toEqual([...onlySql, { skill: "inventory_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

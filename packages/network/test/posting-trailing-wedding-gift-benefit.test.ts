import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["wedding gift benefit", "wedding gift benefit program", "wedding gift provided benefit", "wedding gift allowance benefit", "wedding gift stipend benefit", "wedding gift coverage benefit", "wedding gift perk benefit program", "wedding gift access benefit program", "wedding gift benefit provided", "employee wedding gift benefit", "wedding gift benefit program provided", "wedding gift benefits", "wedding gift benefit included"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["wedding-gift benefit", "wedding-gift benefit program", "wedding gift benefit package", "includes wedding gift benefit", "free wedding gift benefit", "wedding gift benefit-program", "wedding-gift benefit-program", "wedding gift-benefit", "wedding-gift-benefit", "wedding gift-benefit program", "wedding gift benefit plan", "wedding gift benefit offered", "wedding gift benefits program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("wedding gift benefit.").must).toEqual(onlySql);
  expect(post("wedding  gift benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("recruiting coordination").must).toEqual([...onlySql, { skill: "recruiting_coordination", level: 2 }]);
  expect(post("community outreach").must).toEqual([...onlySql, { skill: "community_outreach", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

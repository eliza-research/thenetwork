import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["video streaming benefit", "video streaming benefit program", "video streaming provided benefit", "video streaming allowance benefit", "video streaming stipend benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["video streaming coverage benefit", "video streaming perk benefit program", "video streaming access benefit program", "video streaming benefit provided", "employee video streaming benefit", "video streaming benefit program provided", "video streaming benefits", "video streaming benefit included", "video-streaming benefit", "video-streaming benefit program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation still filters", () => {
  expect(post("video streaming benefit.").must).toEqual(onlySql);
});

test("review follow-up variants", () => {
  for (const tail of ["video streaming-benefit", "video-streaming-benefit", "video streaming benefit-program", "video-streaming benefit-program", "video streaming-benefit program", "video streaming benefit package", "includes video streaming benefit", "free video streaming benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("adjacent real skills survive", () => {
  expect(post("video production").must).toEqual([...onlySql, { skill: "video_production", level: 2 }]);
  expect(post("media relations").must).toEqual([...onlySql, { skill: "media_relations", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

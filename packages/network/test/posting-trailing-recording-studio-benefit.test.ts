import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["recording studio benefit", "recording studio benefit program", "recording studio provided benefit", "recording studio allowance benefit", "recording studio stipend benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["recording studio coverage benefit", "recording studio perk benefit program", "recording studio access benefit program", "recording studio benefit provided", "employee recording studio benefit", "recording studio benefits", "recording studio benefit included", "recording-studio benefit", "recording-studio benefit program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation still filters", () => {
  expect(post("recording studio benefit.").must).toEqual(onlySql);
});

test("review follow-up variants", () => {
  for (const tail of ["recording studio-benefit", "recording-studio-benefit", "recording studio benefit-program", "recording-studio benefit-program", "recording studio-benefit program", "recording studio benefit package", "includes recording studio benefit", "free recording studio benefit", "recording studio benefits program", "recording studio membership benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("adjacent real skills survive", () => {
  expect(post("audio production").must).toEqual([...onlySql, { skill: "audio_production", level: 2 }]);
  expect(post("content creation").must).toEqual([...onlySql, { skill: "content_creation", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

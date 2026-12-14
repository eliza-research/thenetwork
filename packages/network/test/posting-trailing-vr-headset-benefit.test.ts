import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["vr headset benefit", "vr headset benefit program", "vr headset provided benefit", "vr headset allowance benefit", "vr headset stipend benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["vr headset coverage benefit", "vr headset perk benefit program", "vr headset access benefit program", "vr headset benefit provided", "employee vr headset benefit", "vr headset benefit program provided", "vr headset benefits", "vr headset benefit included", "vr-headset benefit", "vr-headset benefit program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation still filters", () => {
  expect(post("vr headset benefit.").must).toEqual(onlySql);
});

test("review follow-up variants", () => {
  for (const tail of ["vr headset-benefit", "vr-headset-benefit", "vr headset benefit-program", "vr-headset benefit-program", "vr headset-benefit program", "vr headset benefit package", "includes vr headset benefit", "free vr headset benefit"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("adjacent real skills survive", () => {
  expect(post("virtual reality").must).toEqual([...onlySql, { skill: "virtual_reality", level: 2 }]);
  expect(post("hardware support").must).toEqual([...onlySql, { skill: "hardware_support", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

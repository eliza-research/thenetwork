import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["barbecue area benefit", "barbecue area benefit program", "barbecue area provided benefit", "barbecue area allowance benefit", "barbecue area stipend benefit", "barbecue area coverage benefit", "barbecue area perk benefit program", "barbecue area access benefit program", "barbecue area benefit provided", "employee barbecue area benefit", "barbecue area benefit program provided", "barbecue area benefits", "barbecue area benefit included"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["barbecue-area benefit", "barbecue-area benefit program", "barbecue area benefit package", "includes barbecue area benefit", "free barbecue area benefit", "barbecue area benefit-program", "barbecue-area benefit-program", "barbecue area-benefit", "barbecue-area-benefit", "barbecue area-benefit program", "barbecue area benefit plan", "barbecue area benefit offered", "barbecue area benefits program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("barbecue area benefit.").must).toEqual(onlySql);
  expect(post("barbecue  area benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("event planning").must).toEqual([...onlySql, { skill: "event_planning", level: 2 }]);
  expect(post("facilities management").must).toEqual([...onlySql, { skill: "facilities_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

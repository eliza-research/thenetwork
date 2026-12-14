import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["track access benefit", "track access benefit program", "track access provided benefit", "track access allowance benefit", "track access stipend benefit", "track access coverage benefit", "track access perk benefit program", "track access access benefit program", "track access benefit provided", "employee track access benefit", "track access benefit program provided", "track access benefits", "track access benefit included", "track access benefit package", "includes track access benefit", "free track access benefit", "track access benefit-program", "track-access benefit-program", "track access benefit plan", "track access benefit offered", "track access benefits program", "track access-benefit", "track-access benefit", "track-access-benefit", "track access-benefit program", "track access benefits package", "employee track access benefits", "track access benefits included", "track-access benefits", "track access benefits plan", "track access benefits offered", "includes track access benefits", "free track access benefits", "a track access benefit", "the track access benefit", "(track access benefit)", "track access benefit?", "track access benefit:", "track access benefits program provided", "track\u2013access benefit", "a track access benefits", "the track access benefits", "free track access benefits program", "includes track access benefit program", "including track access benefit", "including track access benefits", "includes a track access benefit", "includes the track access benefit", "including a track access benefit", "including the track access benefit", "your track access benefit", "track access benefit packages", "track access benefit plans", "track access benefits packages", "track access benefits plans", "track access benefit for everyone", "track access benefits for everyone", "track access benefit for members", "track access benefit for workers", "track\u2014access\u2014benefits"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["free track access benefit program", "track access benefit available", "track access benefits available", "employee track access benefits program", "our track access benefit", "with track access benefit", "track access\u2013benefit", "track access benefit for employees", "track access benefits for employees", "track access benefit for all employees", "track access benefits for all employees", "track access benefit for staff", "track access benefits for staff", "track access benefit for all staff", "track access benefits for all staff", "track\u2014access benefit", "track access\u2014benefit", "track\u2014access benefits", "track access\u2014benefits", "track\u2013access benefits", "track access\u2013benefits", "track access-benefits", "track-access-benefits", "track access-benefits program", "track-access benefits program", "track-access benefit program", "track-access benefit plan", "track-access benefits plan", "track access benefit programs", "track access benefits programs", "track access benefits-program", "track\u2013access benefit program", "track\u2014access benefit program", "a track access benefit program", "the track access benefit program", "a track access benefits program", "track\u2013access\u2013benefit", "track\u2013access\u2013benefits", "track\u2014access\u2014benefit", "track access benefit for team", "track access benefits for team", "track access benefit for the team", "track access benefits for the team"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("track access benefit.").must).toEqual(onlySql);
  expect(post("track  access benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("fitness coaching").must).toEqual([...onlySql, { skill: "fitness_coaching", level: 2 }]);
  expect(post("wellness coaching").must).toEqual([...onlySql, { skill: "wellness_coaching", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

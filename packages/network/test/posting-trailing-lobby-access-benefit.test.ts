import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["lobby access benefit", "lobby access benefit program", "lobby access provided benefit", "lobby access allowance benefit", "lobby access stipend benefit", "lobby access coverage benefit", "lobby access perk benefit program", "lobby access access benefit program", "lobby access benefit provided", "employee lobby access benefit", "lobby access benefit program provided", "lobby access benefits", "lobby access benefit included", "lobby access benefit package", "includes lobby access benefit", "free lobby access benefit", "lobby access benefit-program", "lobby-access benefit-program", "lobby access benefit plan", "lobby access benefit offered", "lobby access benefits program", "lobby access-benefit", "lobby-access benefit", "lobby-access-benefit", "lobby access-benefit program", "lobby access benefits package", "employee lobby access benefits", "lobby access benefits included", "lobby-access benefits", "lobby access benefits plan", "lobby access benefits offered", "includes lobby access benefits", "free lobby access benefits", "a lobby access benefit", "the lobby access benefit", "(lobby access benefit)", "lobby access benefit?", "lobby access benefit:", "lobby access benefits program provided", "lobby\u2013access benefit", "a lobby access benefits", "the lobby access benefits", "free lobby access benefits program", "includes lobby access benefit program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["free lobby access benefit program", "lobby access benefit available", "lobby access benefits available", "employee lobby access benefits program", "our lobby access benefit", "with lobby access benefit", "lobby access\u2013benefit", "lobby access benefit for employees", "lobby access benefits for employees", "lobby access benefit for all employees", "lobby access benefits for all employees", "lobby access benefit for staff", "lobby access benefits for staff", "lobby access benefit for all staff", "lobby access benefits for all staff", "lobby\u2014access benefit", "lobby access\u2014benefit", "lobby\u2014access benefits", "lobby access\u2014benefits", "lobby\u2013access benefits", "lobby access\u2013benefits", "lobby access-benefits", "lobby-access-benefits", "lobby access-benefits program", "lobby-access benefits program", "lobby-access benefit program", "lobby-access benefit plan", "lobby-access benefits plan", "lobby access benefit programs", "lobby access benefits programs", "lobby access benefits-program", "lobby\u2013access benefit program", "lobby\u2014access benefit program", "a lobby access benefit program", "the lobby access benefit program", "a lobby access benefits program", "lobby\u2013access\u2013benefit", "lobby\u2013access\u2013benefits", "lobby\u2014access\u2014benefit", "lobby access benefit for team", "lobby access benefits for team", "lobby access benefit for the team", "lobby access benefits for the team"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("lobby access benefit.").must).toEqual(onlySql);
  expect(post("lobby  access benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("event planning").must).toEqual([...onlySql, { skill: "event_planning", level: 2 }]);
  expect(post("facilities management").must).toEqual([...onlySql, { skill: "facilities_management", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

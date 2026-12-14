import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, ${tail}`);
const onlySql = [{ skill: "sql", level: 2 }];

test("a trailing clause is not a must-have skill", () => {
  for (const tail of ["climbing gym benefit", "climbing gym benefit program", "climbing gym provided benefit", "climbing gym allowance benefit", "climbing gym stipend benefit", "climbing gym coverage benefit", "climbing gym perk benefit program", "climbing gym access benefit program", "climbing gym benefit provided", "employee climbing gym benefit", "climbing gym benefit program provided", "climbing gym benefits", "climbing gym benefit included"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("more trailing clause forms are not must-have skills", () => {
  for (const tail of ["climbing-gym benefit", "climbing-gym benefit program", "climbing gym benefit package", "includes climbing gym benefit", "free climbing gym benefit", "climbing gym benefit-program", "climbing-gym benefit-program", "climbing gym-benefit", "climbing-gym-benefit", "climbing gym-benefit program", "climbing gym benefit plan", "climbing gym benefit offered", "climbing gym benefits program"]) {
    expect(post(tail).must, tail).toEqual(onlySql);
  }
});

test("sentence-final punctuation and extra internal whitespace still filter", () => {
  expect(post("climbing gym benefit.").must).toEqual(onlySql);
  expect(post("climbing  gym benefit").must).toEqual(onlySql);
});

test("adjacent real skills survive", () => {
  expect(post("fitness coaching").must).toEqual([...onlySql, { skill: "fitness_coaching", level: 2 }]);
  expect(post("wellness coaching").must).toEqual([...onlySql, { skill: "wellness_coaching", level: 2 }]);
  expect(post("operations management").must).toEqual([...onlySql, { skill: "operations_management", level: 2 }]);
  expect(post("Python").must).toEqual([...onlySql, { skill: "python", level: 2 }]);
});

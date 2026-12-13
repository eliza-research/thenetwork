import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, remote, must have SQL, ${tail}`);

test("a trailing work-authorization, background-check or drug-test requirement is not a must-have skill", () => {
  expect(post("work authorization required").must).toEqual([{ skill: "sql", level: 2 }]);
  expect(post("background check required").must).toEqual([{ skill: "sql", level: 2 }]);
  expect(post("must pass a background check").must).toEqual([{ skill: "sql", level: 2 }]);
  expect(post("drug test required").must).toEqual([{ skill: "sql", level: 2 }]);
  expect(post("drug screening required").must).toEqual([{ skill: "sql", level: 2 }]);
});

test("a trailing licence, age or transportation requirement is not a must-have skill", () => {
  expect(post("valid driver license").must).toEqual([{ skill: "sql", level: 2 }]);
  expect(post("valid driver's license required").must).toEqual([{ skill: "sql", level: 2 }]);
  expect(post("must be 18+").must).toEqual([{ skill: "sql", level: 2 }]);
  expect(post("must be 18 or older").must).toEqual([{ skill: "sql", level: 2 }]);
  expect(post("reliable transportation required").must).toEqual([{ skill: "sql", level: 2 }]);
  expect(post("willing to relocate").must).toEqual([{ skill: "sql", level: 2 }]);
});

test("eligibility-adjacent skills and a plain list are unchanged", () => {
  expect(post("background-check software").must)
    .toEqual([{ skill: "sql", level: 2 }, { skill: "background_check_software", level: 2 }]);
  expect(post("driver training").must)
    .toEqual([{ skill: "sql", level: 2 }, { skill: "driver_training", level: 2 }]);
  expect(post("Python").must)
    .toEqual([{ skill: "sql", level: 2 }, { skill: "python", level: 2 }]);
});

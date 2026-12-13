import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, remote, must have SQL, ${tail}`);

test("a trailing immediate-start clause is not a must-have skill", () => {
  expect(post("immediate start").must).toEqual([{ skill: "sql", level: 2 }]);
  expect(post("start immediately").must).toEqual([{ skill: "sql", level: 2 }]);
  expect(post("available immediately").must).toEqual([{ skill: "sql", level: 2 }]);
});

test("a trailing language-plus or diploma clause is not a must-have skill", () => {
  expect(post("bilingual a plus").must).toEqual([{ skill: "sql", level: 2 }]);
  expect(post("bilingual preferred").must).toEqual([{ skill: "sql", level: 2 }]);
  expect(post("spanish a plus").must).toEqual([{ skill: "sql", level: 2 }]);
  expect(post("high school diploma required").must).toEqual([{ skill: "sql", level: 2 }]);
  expect(post("high school diploma").must).toEqual([{ skill: "sql", level: 2 }]);
  expect(post("ged required").must).toEqual([{ skill: "sql", level: 2 }]);
});

test("qualification-adjacent skills and a plain list are unchanged", () => {
  expect(post("spanish").must)
    .toEqual([{ skill: "sql", level: 2 }, { skill: "spanish", level: 2 }]);
  expect(post("bilingual customer support").must)
    .toEqual([{ skill: "sql", level: 2 }, { skill: "bilingual_customer_support", level: 2 }]);
  expect(post("Python").must)
    .toEqual([{ skill: "sql", level: 2 }, { skill: "python", level: 2 }]);
});

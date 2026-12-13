import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, remote, must have SQL, ${tail}`);

test("a trailing benefits or equity clause is not a must-have skill", () => {
  expect(post("benefits included").must).toEqual([{ skill: "sql", level: 2 }]);
  expect(post("benefits: health and dental").must).toEqual([{ skill: "sql", level: 2 }]);
  expect(post("equity: 0.1%").must).toEqual([{ skill: "sql", level: 2 }]);
  expect(post("benefits: health, dental").must).toEqual([{ skill: "sql", level: 2 }]);
});

test("a trailing PTO or bonus clause is not a must-have skill", () => {
  expect(post("PTO: unlimited").must).toEqual([{ skill: "sql", level: 2 }]);
  expect(post("bonus: 10%").must).toEqual([{ skill: "sql", level: 2 }]);
});

test("comp-adjacent skills and a plain list are unchanged", () => {
  expect(post("benefits administration").must)
    .toEqual([{ skill: "sql", level: 2 }, { skill: "benefits_administration", level: 2 }]);
  expect(post("Python").must)
    .toEqual([{ skill: "sql", level: 2 }, { skill: "python", level: 2 }]);
});

test("prefixed and colon-less comp clauses are not must-have skills, and a later skill survives", () => {
  expect(post("signing bonus: $5k").must).toEqual([{ skill: "sql", level: 2 }]);
  expect(post("annual bonus: 10%").must).toEqual([{ skill: "sql", level: 2 }]);
  expect(post("equity 0.1%").must).toEqual([{ skill: "sql", level: 2 }]);
  expect(post("PTO unlimited").must).toEqual([{ skill: "sql", level: 2 }]);
  expect(post("bonus 10%").must).toEqual([{ skill: "sql", level: 2 }]);
  expect(post("benefits health and dental").must).toEqual([{ skill: "sql", level: 2 }]);
  expect(post("equity: 1%, Python").must)
    .toEqual([{ skill: "sql", level: 2 }, { skill: "python", level: 2 }]);
  expect(post("benefits: health, dental, Python").must)
    .toEqual([{ skill: "sql", level: 2 }, { skill: "python", level: 2 }]);
  expect(post("equity research").must)
    .toEqual([{ skill: "sql", level: 2 }, { skill: "equity_research", level: 2 }]);
});

import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, remote, must have SQL, ${tail}`);

test("a trailing relocation, travel or shift clause is not a must-have skill", () => {
  expect(post("relocation provided").must).toEqual([{ skill: "sql", level: 2 }]);
  expect(post("relocation: provided, housing included").must).toEqual([{ skill: "sql", level: 2 }]);
  expect(post("travel: 20%").must).toEqual([{ skill: "sql", level: 2 }]);
  expect(post("shift: nights").must).toEqual([{ skill: "sql", level: 2 }]);
});

test("a trailing hours, contract-length or on-call clause is not a must-have skill", () => {
  expect(post("hours: 40 per week").must).toEqual([{ skill: "sql", level: 2 }]);
  expect(post("contract length: 6 months").must).toEqual([{ skill: "sql", level: 2 }]);
  expect(post("on-call rotation").must).toEqual([{ skill: "sql", level: 2 }]);
  expect(post("relocation provided, housing included").must).toEqual([{ skill: "sql", level: 2 }]);
  expect(post("on-call: weekly").must).toEqual([{ skill: "sql", level: 2 }]);
});

test("logistics-adjacent skills and a plain list are unchanged", () => {
  expect(post("travel nursing").must)
    .toEqual([{ skill: "sql", level: 2 }, { skill: "travel_nursing", level: 2 }]);
  expect(post("shift scheduling").must)
    .toEqual([{ skill: "sql", level: 2 }, { skill: "shift_scheduling", level: 2 }]);
  expect(post("Python").must)
    .toEqual([{ skill: "sql", level: 2 }, { skill: "python", level: 2 }]);
});

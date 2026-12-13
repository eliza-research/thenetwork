import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

const post = (tail: string) => parsePosting(`hiring a data analyst, $90k-$120k, remote, must have SQL, ${tail}`);

test("a trailing parking, dress-code or office-perk clause is not a must-have skill", () => {
  expect(post("free parking").must).toEqual([{ skill: "sql", level: 2 }]);
  expect(post("casual dress code").must).toEqual([{ skill: "sql", level: 2 }]);
  expect(post("free lunch").must).toEqual([{ skill: "sql", level: 2 }]);
  expect(post("gym membership").must).toEqual([{ skill: "sql", level: 2 }]);
  expect(post("unlimited coffee").must).toEqual([{ skill: "sql", level: 2 }]);
  expect(post("pet friendly office").must).toEqual([{ skill: "sql", level: 2 }]);
});

test("a trailing culture or growth clause is not a must-have skill", () => {
  expect(post("supportive team").must).toEqual([{ skill: "sql", level: 2 }]);
  expect(post("work-life balance").must).toEqual([{ skill: "sql", level: 2 }]);
  expect(post("positive work environment").must).toEqual([{ skill: "sql", level: 2 }]);
  expect(post("inclusive workplace").must).toEqual([{ skill: "sql", level: 2 }]);
  expect(post("growth opportunities").must).toEqual([{ skill: "sql", level: 2 }]);
  expect(post("advancement opportunities").must).toEqual([{ skill: "sql", level: 2 }]);
  expect(post("career growth").must).toEqual([{ skill: "sql", level: 2 }]);
});

test("perk-adjacent skills and a plain list are unchanged", () => {
  expect(post("growth marketing").must)
    .toEqual([{ skill: "sql", level: 2 }, { skill: "growth_marketing", level: 2 }]);
  expect(post("parking management").must)
    .toEqual([{ skill: "sql", level: 2 }, { skill: "parking_management", level: 2 }]);
  expect(post("team leadership").must)
    .toEqual([{ skill: "sql", level: 2 }, { skill: "team_leadership", level: 2 }]);
  expect(post("Python").must)
    .toEqual([{ skill: "sql", level: 2 }, { skill: "python", level: 2 }]);
});

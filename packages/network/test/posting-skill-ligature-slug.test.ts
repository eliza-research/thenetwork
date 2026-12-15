import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

test("a must-have skill folds letters that do not decompose instead of splitting the word", () => {
  const draft = parsePosting("hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have Straße, Æsop, smørrebrød");
  expect(draft.must).toEqual([
    { skill: "strasse", level: 2 },
    { skill: "aesop", level: 2 },
    { skill: "smorrebrod", level: 2 },
  ]);
});

test("plain and accented must-have skills are unchanged", () => {
  const draft = parsePosting("hiring a data analyst, $90k-$120k, hybrid in Brooklyn, must have SQL, café service");
  expect(draft.must).toEqual([
    { skill: "sql", level: 2 },
    { skill: "cafe_service", level: 2 },
  ]);
});

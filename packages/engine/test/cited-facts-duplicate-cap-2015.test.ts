import { expect, test } from "vitest";
import { parseCitedFacts } from "../src/judgeCommon.ts";

test("a repeated cited fact does not spend the cap", () => {
  const repeated = { ref: "P1", field: "intents[0]", fact: "wants a tennis partner" };
  const out = parseCitedFacts([
    ...Array.from({ length: 12 }, () => ({ ...repeated })),
    { ref: "P2", field: "presence[0]", fact: "is in Astoria this week" },
  ]);
  expect(out).toEqual([
    repeated,
    { ref: "P2", field: "presence[0]", fact: "is in Astoria this week" },
  ]);
});

test("the same fact cited for a different field is a distinct citation", () => {
  const out = parseCitedFacts([
    { ref: "P1", field: "intents[0]", fact: "wants a tennis partner" },
    { ref: "P1", field: "intents[1]", fact: "wants a tennis partner" },
    { ref: " P1 ", field: "intents[0]", fact: " wants a tennis partner " },
  ]);
  expect(out).toHaveLength(2);
});

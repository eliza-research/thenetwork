import { describe, expect, test } from "vitest";
import { buildStandardScreeningQuestions } from "../src/externalEvents.ts";

const prompt = (interest: string) => buildStandardScreeningQuestions(interest)[1]!.label;

describe("screening question prompt", () => {
  test("an -ing interest gets its own prompt, like the base form", () => {
    expect(prompt("hiking")).toContain("explore or try");
    expect(prompt("cycling")).toContain("explore or try");
    expect(prompt("cooking")).toContain("make, taste, or chat about");
    expect(prompt("baking")).toContain("make, taste, or chat about");
    expect(prompt("reading")).toContain("explore or discuss");
    expect(prompt("writing")).toContain("explore or discuss");
  });

  test("the forms that already worked are unchanged", () => {
    expect(prompt("trail_walk")).toContain("explore or try");
    expect(prompt("coffee_tasting")).toContain("make, taste, or chat about");
    expect(prompt("book_club")).toContain("explore or discuss");
    expect(prompt("board_games")).toContain("play or chat about");
  });
});

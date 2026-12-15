import { describe, expect, test } from "vitest";
import { buildStandardScreeningQuestions } from "../src/externalEvents.ts";

describe("core-external-screening-whitespace", () => {
  test("core-external-screening-whitespace", () => {
    const q = buildStandardScreeningQuestions("chess\n\n  club\t nights"); expect(q[1]!.label).toContain("chess club nights"); expect(q[1]!.label).not.toContain("\n");
    expect(buildStandardScreeningQuestions("board_games")[1]!.label).toContain("board games");
  });
});

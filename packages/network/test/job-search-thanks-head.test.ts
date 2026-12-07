import { describe, expect, test } from "vitest";
import { namesPeonSearch, peonSearchCommand } from "../service/peon-candidate-search.ts";

// peon-candidate-search.integration.test.ts: a plain "PEON JOB SEARCH data
// analyst; level 2; minimum $85k; mode remote; skills sql=3" text starts the
// member's job search draft. A thanks-headed form of the same start text is
// the same explicit command.
describe("peon job search thanks head", () => {
  test("a thanks-headed job search text starts the draft", () => {
    expect(peonSearchCommand("PEON JOB SEARCH data analyst")).toMatchObject({ kind: "draft" });
    for (const text of [
      "thanks, peon job search data analyst",
      "thanks so much, peon job search data analyst; level 2; minimum $85k; mode remote; skills sql=3",
      "thank you, job search data analyst",
      "thx, peon job search",
      "ty, peon job search accountant",
    ]) {
      expect(peonSearchCommand(text), text).toMatchObject({ kind: "draft" });
    }
    expect(
      peonSearchCommand("thanks, peon job search data analyst; level 2; minimum $85k; mode remote; skills sql=3"),
    ).toEqual(
      peonSearchCommand("PEON JOB SEARCH data analyst; level 2; minimum $85k; mode remote; skills sql=3"),
    );
    expect(namesPeonSearch("thanks, peon job search data analyst")).toBe(true);
  });

  test("the parser and the shared-line detector agree on the greeting forms", () => {
    for (const text of [
      "THANKS SO MUCH, PEON JOB SEARCH data analyst",
      "thank you,\tpeon job search data analyst",
      "thanks， peon job search data analyst",
    ]) {
      expect(peonSearchCommand(text), text).toMatchObject({ kind: "draft" });
      expect(namesPeonSearch(text), `shared-line app detection: ${text}`).toBe(true);
    }
  });

  test("keeps quoted, refused, and conditional forms unread", () => {
    for (const text of [
      "she said thanks, peon job search data analyst",
      "no thanks, peon job search data analyst",
      "\"thanks, peon job search data analyst\"",
      "thanks, don't peon job search data analyst",
      "if you can, thanks, peon job search data analyst",
      "thanks for the peon job search data analyst",
    ]) {
      expect(peonSearchCommand(text), text).toBeUndefined();
      expect(namesPeonSearch(text), text).toBe(false);
    }
  });
});

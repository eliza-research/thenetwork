import { describe, expect, test } from "vitest";
import { namesPeonSearch, peonSearchCommand } from "../service/peon-candidate-search.ts";

const reference = "search_abcdefghijklmnop";

describe("Peon job search confirmation with a polite tail", () => {
  test("reads a direct confirmation that quotes the exact draft reference", () => {
    for (const tail of [" please", ", please", " thanks", ", thank you", " thank you so much", " please."]) {
      const text = `CONFIRM PEON JOB SEARCH ${reference}${tail}`;
      expect(peonSearchCommand(text), text).toEqual({ kind: "confirm", reference });
      expect(namesPeonSearch(text), text).toBe(true);
    }
  });

  test("keeps quoted, conditional, and question forms unread", () => {
    for (const text of [
      `she said CONFIRM PEON JOB SEARCH ${reference} please`,
      `CONFIRM PEON JOB SEARCH ${reference} please tomorrow`,
      `CONFIRM PEON JOB SEARCH ${reference} please?`,
      `do not CONFIRM PEON JOB SEARCH ${reference} please`,
    ]) {
      expect(peonSearchCommand(text), text).toBeUndefined();
      expect(namesPeonSearch(text), text).toBe(false);
    }
  });
});

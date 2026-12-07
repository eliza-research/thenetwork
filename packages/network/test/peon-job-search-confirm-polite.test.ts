import { describe, expect, test } from "vitest";
import { namesPeonSearch, peonSearchCommand } from "../service/peon-candidate-search.ts";
import { namesPeonGigSearch, peonGigSearchCommand } from "../service/peon-gig-search.ts";

const reference = "search_abcdefghijklmnop";

describe("Peon job search confirmation with a polite tail", () => {
  test("reads a direct confirmation that quotes the exact draft reference", () => {
    for (const tail of [" please", ", please", " thanks", ", thank you", " thank you so much", " please."]) {
      const text = `CONFIRM PEON JOB SEARCH ${reference}${tail}`;
      expect(peonSearchCommand(text), text).toEqual({ kind: "confirm", reference });
      expect(namesPeonSearch(text), text).toBe(true);
      const cancel = `CANCEL PEON JOB SEARCH ${reference}${tail}`;
      expect(peonSearchCommand(cancel), cancel).toEqual({ kind: "cancel", reference });
      expect(namesPeonSearch(cancel), cancel).toBe(true);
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

describe("Peon gig search confirmation with a polite tail", () => {
  const gigReference = "gig_abcdefghijklmnop";

  test("reads a direct confirmation that quotes the exact draft reference", () => {
    for (const tail of ["", " please", ", please", " thanks", ", thank you", " thank you so much", " please."]) {
      const text = `CONFIRM PEON GIG SEARCH ${gigReference}${tail}`;
      expect(peonGigSearchCommand(text), text).toEqual({ kind: "confirm", reference: gigReference });
      expect(namesPeonGigSearch(text), text).toBe(true);
      const cancel = `CANCEL PEON GIG SEARCH ${gigReference}${tail}`;
      expect(peonGigSearchCommand(cancel), cancel).toEqual({ kind: "cancel", reference: gigReference });
      expect(namesPeonGigSearch(cancel), cancel).toBe(true);
    }
  });

  test("keeps quoted, conditional, and question forms unread", () => {
    for (const text of [
      `she said CONFIRM PEON GIG SEARCH ${gigReference} please`,
      `CONFIRM PEON GIG SEARCH ${gigReference} please tomorrow`,
      `CONFIRM PEON GIG SEARCH ${gigReference} please?`,
      `do not CONFIRM PEON GIG SEARCH ${gigReference} please`,
    ]) {
      expect(peonGigSearchCommand(text), text).toBeUndefined();
      expect(namesPeonGigSearch(text), text).toBe(false);
    }
  });
});

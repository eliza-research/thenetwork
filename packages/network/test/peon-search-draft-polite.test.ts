import { describe, expect, test } from "vitest";
import { namesPeonSearch, peonSearchCommand } from "../service/peon-candidate-search.ts";
import { namesPeonGigSearch, peonGigSearchCommand } from "../service/peon-gig-search.ts";

describe("Peon search draft command with a polite tail", () => {
  test("reads a direct gig search draft that ends with a polite tail", () => {
    const base = "PEON GIG SEARCH photography; rate $75/hr; mode onsite; areas manhattan, brooklyn; skills portraits";
    const expected = peonGigSearchCommand(base);
    expect(expected?.kind).toBe("draft");
    for (const tail of [" please", ", please", " thanks", ", thank you", " thank you so much", " please.", " pls", ", thx"]) {
      const text = `${base}${tail}`;
      expect(peonGigSearchCommand(text), text).toEqual(expected);
      expect(namesPeonGigSearch(text), text).toBe(true);
    }
    expect(peonGigSearchCommand("PEON GIG SEARCH photography; mode remote, thanks")).toEqual(
      peonGigSearchCommand("PEON GIG SEARCH photography; mode remote"),
    );
  });

  test("reads a direct job search draft that ends with a polite tail", () => {
    const base = "PEON JOB SEARCH data analyst; level 2; minimum $85k; mode remote; skills sql=3";
    const expected = peonSearchCommand(base);
    expect(expected?.kind).toBe("draft");
    for (const tail of [" please", ", please", " thanks", ", thank you", " thank you so much", " please.", " pls", ", thx"]) {
      const text = `${base}${tail}`;
      expect(peonSearchCommand(text), text).toEqual(expected);
      expect(namesPeonSearch(text), text).toBe(true);
    }
  });

  test("keeps quoted, conditional, and question forms unread as drafts with terms", () => {
    for (const text of [
      "she said PEON GIG SEARCH photography; mode remote please",
      "PEON GIG SEARCH photography; mode remote please tomorrow",
      "PEON JOB SEARCH data analyst; level 2; mode remote please?",
      "do not PEON JOB SEARCH data analyst; level 2; mode remote please",
    ]) {
      const command = text.includes("GIG") ? peonGigSearchCommand(text) : peonSearchCommand(text);
      expect(command?.kind === "draft" ? command.terms : command, text).toBeUndefined();
    }
  });
});

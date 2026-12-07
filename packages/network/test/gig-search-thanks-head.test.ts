import { describe, expect, test } from "vitest";
import { peonGigSearchCommand } from "../service/peon-gig-search.ts";

// peon-postings.integration.test.ts: a plain "PEON GIG SEARCH photography;
// rate $50/hr; ..." text starts the member's gig search draft. A
// thanks-headed form of the same start text is the same explicit command.
describe("peon gig search thanks head", () => {
  test("a thanks-headed gig search text starts the draft", () => {
    expect(peonGigSearchCommand("PEON GIG SEARCH photography")).toMatchObject({ kind: "draft" });
    for (const text of [
      "thanks, peon gig search photography",
      "please peon gig search photography",
      "pls, peon gig search photography",
      "thanks so much, peon gig search photography; rate $50/hr; mode onsite; areas brooklyn; skills event_photo",
      "thank you, gig search photography",
      "thx, peon gig search",
      "ty, peon gig search tutoring",
    ]) {
      expect(peonGigSearchCommand(text), text).toMatchObject({ kind: "draft" });
    }
    expect(
      peonGigSearchCommand("thanks, peon gig search photography; rate $50/hr; mode onsite; areas brooklyn; skills event_photo"),
    ).toEqual(
      peonGigSearchCommand("PEON GIG SEARCH photography; rate $50/hr; mode onsite; areas brooklyn; skills event_photo"),
    );
    expect(
      peonGigSearchCommand("please peon gig search photography; rate $50/hr; mode onsite; areas brooklyn; skills event_photo"),
    ).toEqual(
      peonGigSearchCommand("PEON GIG SEARCH photography; rate $50/hr; mode onsite; areas brooklyn; skills event_photo"),
    );
  });

  test("keeps quoted, refused, and conditional forms unread", () => {
    for (const text of [
      "she said thanks, peon gig search photography",
      "no thanks, peon gig search photography",
      "\"thanks, peon gig search photography\"",
      "thanks, don't peon gig search photography",
      "please don't peon gig search photography",
      "no please, peon gig search photography",
      "if you can, thanks, peon gig search photography",
      "thanks for the peon gig search photography",
    ]) {
      expect(peonGigSearchCommand(text), text).toBeUndefined();
    }
  });
});

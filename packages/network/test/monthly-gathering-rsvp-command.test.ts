// A member who answers the monthly gathering invitation card ("Reply with
// the line below to reserve a place. RSVP GATHERING <ref> <revision> YES")
// with a courtesy word still has the place reserved, and a member who
// withdraws with the card's WITHDRAW line plus a courtesy word still has
// the RSVP withdrawn.
import { describe, expect, test } from "vitest";
import { gatheringRsvpCommand, gatheringRsvpReference } from "../service/monthly-gathering-rsvp.ts";

const ID = "123e4567-e89b-12d3-a456-426614174000";
const REF = gatheringRsvpReference(ID);

describe("monthly gathering RSVP command", () => {
  test("the bare card lines reserve and withdraw a place", () => {
    expect(gatheringRsvpCommand(`RSVP GATHERING ${REF} 1 YES`)).toEqual({ id: ID, revision: 1, choice: "attending" });
    expect(gatheringRsvpCommand(`RSVP GATHERING ${REF} 1 YES WITH GROUPING`)).toEqual({ id: ID, revision: 1, choice: "grouping" });
    expect(gatheringRsvpCommand(`RSVP GATHERING ${REF} 1 YES.`)).toEqual({ id: ID, revision: 1, choice: "attending" });
    expect(gatheringRsvpCommand(`WITHDRAW GATHERING ${REF} 1`)).toEqual({ id: ID, revision: 1, choice: "withdrawn" });
  });

  test("a direct RSVP or withdrawal with a courtesy word is still read", () => {
    for (const text of [
      `RSVP GATHERING ${REF} 1 YES please`,
      `RSVP GATHERING ${REF} 1 YES, thanks`,
      `RSVP GATHERING ${REF} 1 YES thank you`,
      `RSVP GATHERING ${REF} 1 YES pls`,
      `RSVP GATHERING ${REF} 1 YES thx`,
      `RSVP GATHERING ${REF} 1 YES WITH GROUPING please`,
    ]) {
      expect(gatheringRsvpCommand(text), text).toEqual({
        id: ID, revision: 1, choice: text.includes("GROUPING") ? "grouping" : "attending",
      });
    }
    expect(gatheringRsvpCommand(`WITHDRAW GATHERING ${REF} 1 please`)).toEqual({ id: ID, revision: 1, choice: "withdrawn" });
    expect(gatheringRsvpCommand(`please RSVP GATHERING ${REF} 1 YES`)).toEqual({ id: ID, revision: 1, choice: "attending" });
    expect(gatheringRsvpCommand(`pls RSVP GATHERING ${REF} 1 YES`)).toEqual({ id: ID, revision: 1, choice: "attending" });
    expect(gatheringRsvpCommand(`Please, RSVP GATHERING ${REF} 1 YES`)).toEqual({ id: ID, revision: 1, choice: "attending" });
    expect(gatheringRsvpCommand(`Please WITHDRAW GATHERING ${REF} 1`)).toEqual({ id: ID, revision: 1, choice: "withdrawn" });
  });

  test("a question, a relayed line or a missing YES is not an RSVP", () => {
    for (const text of [
      `RSVP GATHERING ${REF} 1 YES?`,
      `RSVP GATHERING ${REF} 1 YES please?`,
      `she said RSVP GATHERING ${REF} 1 YES`,
      `RSVP GATHERING ${REF} 1`,
      `RSVP GATHERING ${REF} 0 YES please`,
      `WITHDRAW GATHERING ${REF} 1 yesterday`,
      `RSVP GATHERING ${REF} 1 YES please WITH GROUPING`,
      `please RSVP GATHERING ${REF} 1 YES?`,
      `she said please RSVP GATHERING ${REF} 1 YES`,
    ]) {
      expect(gatheringRsvpCommand(text), text).toBeUndefined();
    }
  });
});

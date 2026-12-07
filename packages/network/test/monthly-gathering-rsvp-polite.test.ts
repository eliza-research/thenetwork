import { describe, expect, it } from "vitest";
import { gatheringRsvpCommand, gatheringRsvpReference } from "../service/monthly-gathering-rsvp.ts";

const id = "123e4567-e89b-12d3-a456-426614174000";
const ref = gatheringRsvpReference(id);

describe("polite monthly gathering RSVP command", () => {
  it("reads an RSVP or withdrawal with a polite frame", () => {
    expect(gatheringRsvpCommand(`RSVP GATHERING ${ref} 1 YES please`))
      .toEqual({ id, revision: 1, choice: "attending" });
    expect(gatheringRsvpCommand(`please RSVP GATHERING ${ref} 1 YES WITH GROUPING`))
      .toEqual({ id, revision: 1, choice: "grouping" });
    expect(gatheringRsvpCommand(`RSVP GATHERING ${ref} 1 YES, thank you so much!`))
      .toEqual({ id, revision: 1, choice: "attending" });
    expect(gatheringRsvpCommand(`WITHDRAW GATHERING ${ref} 1 thanks`))
      .toEqual({ id, revision: 1, choice: "withdrawn" });
    expect(gatheringRsvpCommand(`thanks, WITHDRAW GATHERING ${ref} 1`))
      .toEqual({ id, revision: 1, choice: "withdrawn" });
    expect(gatheringRsvpCommand(`pls RSVP GATHERING ${ref} 1 YES`))
      .toEqual({ id, revision: 1, choice: "attending" });
    expect(gatheringRsvpCommand(`RSVP GATHERING ${ref} 1 YES thx`))
      .toEqual({ id, revision: 1, choice: "attending" });
  });

  it("keeps non-direct RSVP texts unread", () => {
    expect(gatheringRsvpCommand(`she said RSVP GATHERING ${ref} 1 YES please`)).toBeUndefined();
    expect(gatheringRsvpCommand(`RSVP GATHERING ${ref} 1 YES please tomorrow`)).toBeUndefined();
    expect(gatheringRsvpCommand(`RSVP GATHERING ${ref} 1 YES, if you can`)).toBeUndefined();
    expect(gatheringRsvpCommand(`"RSVP GATHERING ${ref} 1 YES please"`)).toBeUndefined();
    expect(gatheringRsvpCommand(`WITHDRAW GATHERING ${ref} 1 please do not`)).toBeUndefined();
  });
});

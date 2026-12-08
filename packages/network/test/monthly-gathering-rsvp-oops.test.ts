import { describe, expect, it } from "vitest";
import { gatheringRsvpCommand, gatheringRsvpReference } from "../service/monthly-gathering-rsvp.ts";

const id = "123e4567-e89b-12d3-a456-426614174000";
const ref = gatheringRsvpReference(id);

describe("oops-headed monthly gathering RSVP command", () => {
  it("reads an RSVP or withdrawal with an oops head", () => {
    expect(gatheringRsvpCommand(`oops, RSVP GATHERING ${ref} 1 YES`))
      .toEqual({ id, revision: 1, choice: "attending" });
    expect(gatheringRsvpCommand(`oops RSVP GATHERING ${ref} 1 YES WITH GROUPING`))
      .toEqual({ id, revision: 1, choice: "grouping" });
    expect(gatheringRsvpCommand(`oops! WITHDRAW GATHERING ${ref} 1`))
      .toEqual({ id, revision: 1, choice: "withdrawn" });
    expect(gatheringRsvpCommand(`Oops, RSVP GATHERING ${ref} 1 YES`))
      .toEqual({ id, revision: 1, choice: "attending" });
    expect(gatheringRsvpCommand(`oops, RSVP GATHERING ${ref} 1 YES.`))
      .toEqual({ id, revision: 1, choice: "attending" });
    expect(gatheringRsvpCommand(`oops, WITHDRAW GATHERING ${ref} 1`))
      .toEqual({ id, revision: 1, choice: "withdrawn" });
  });

  it("keeps non-direct RSVP texts unread", () => {
    expect(gatheringRsvpCommand(`she said RSVP GATHERING ${ref} 1 YES`)).toBeUndefined();
    expect(gatheringRsvpCommand(`oops, RSVP GATHERING ${ref} 1 YES please tomorrow`)).toBeUndefined();
    expect(gatheringRsvpCommand(`oops, RSVP GATHERING ${ref} 1 YES, if you can`)).toBeUndefined();
    expect(gatheringRsvpCommand(`"oops, RSVP GATHERING ${ref} 1 YES"`)).toBeUndefined();
    expect(gatheringRsvpCommand(`oops, tell them RSVP GATHERING ${ref} 1 YES`)).toBeUndefined();
    expect(gatheringRsvpCommand(`oops, maybe RSVP GATHERING ${ref} 1 YES`)).toBeUndefined();
    expect(gatheringRsvpCommand(`oops, WITHDRAW GATHERING ${ref} 1 please do not`)).toBeUndefined();
    expect(gatheringRsvpCommand("oops, I'll be there")).toBeUndefined();
    expect(gatheringRsvpCommand("oops, count me in")).toBeUndefined();
  });
});

import { describe, expect, it } from "vitest";
import { gatheringRsvpCommand, gatheringRsvpReference } from "../service/monthly-gathering-rsvp.ts";

const id = "123e4567-e89b-12d3-a456-426614174000";
const ref = gatheringRsvpReference(id);

describe("greeting-headed monthly gathering RSVP command", () => {
  it("reads an RSVP with a greeting head", () => {
    expect(gatheringRsvpCommand(`hey, RSVP GATHERING ${ref} 1 YES`))
      .toEqual({ id, revision: 1, choice: "attending" });
    expect(gatheringRsvpCommand(`hi, RSVP GATHERING ${ref} 1 YES`))
      .toEqual({ id, revision: 1, choice: "attending" });
    expect(gatheringRsvpCommand(`hello, RSVP GATHERING ${ref} 1 YES`))
      .toEqual({ id, revision: 1, choice: "attending" });
    expect(gatheringRsvpCommand(`hey there, RSVP GATHERING ${ref} 1 YES`))
      .toEqual({ id, revision: 1, choice: "attending" });
    expect(gatheringRsvpCommand(`good morning, RSVP GATHERING ${ref} 1 YES`))
      .toEqual({ id, revision: 1, choice: "attending" });
    expect(gatheringRsvpCommand(`hello! RSVP GATHERING ${ref} 1 YES`))
      .toEqual({ id, revision: 1, choice: "attending" });
    expect(gatheringRsvpCommand(`hey RSVP GATHERING ${ref} 1 YES`))
      .toEqual({ id, revision: 1, choice: "attending" });
  });

  it("reads a grouping RSVP and a withdrawal with a greeting head", () => {
    expect(gatheringRsvpCommand(`hey, RSVP GATHERING ${ref} 1 YES WITH GROUPING`))
      .toEqual({ id, revision: 1, choice: "grouping" });
    expect(gatheringRsvpCommand(`hello, WITHDRAW GATHERING ${ref} 1`))
      .toEqual({ id, revision: 1, choice: "withdrawn" });
    expect(gatheringRsvpCommand(`hi, WITHDRAW GATHERING ${ref} 1`))
      .toEqual({ id, revision: 1, choice: "withdrawn" });
  });

  it("keeps the bare command readable", () => {
    expect(gatheringRsvpCommand(`RSVP GATHERING ${ref} 1 YES`))
      .toEqual({ id, revision: 1, choice: "attending" });
    expect(gatheringRsvpCommand(`WITHDRAW GATHERING ${ref} 1`))
      .toEqual({ id, revision: 1, choice: "withdrawn" });
  });

  it("keeps non-direct greeting-headed RSVP texts unread", () => {
    expect(gatheringRsvpCommand(`she said RSVP GATHERING ${ref} 1 YES`)).toBeUndefined();
    expect(gatheringRsvpCommand(`hey, RSVP GATHERING ${ref} 1 YES please tomorrow`)).toBeUndefined();
    expect(gatheringRsvpCommand(`hey, RSVP GATHERING ${ref} 1 YES, if you can`)).toBeUndefined();
    expect(gatheringRsvpCommand(`"hey, RSVP GATHERING ${ref} 1 YES"`)).toBeUndefined();
    expect(gatheringRsvpCommand(`hey, tell them RSVP GATHERING ${ref} 1 YES`)).toBeUndefined();
    expect(gatheringRsvpCommand(`hey there, maybe RSVP GATHERING ${ref} 1 YES`)).toBeUndefined();
  });
});

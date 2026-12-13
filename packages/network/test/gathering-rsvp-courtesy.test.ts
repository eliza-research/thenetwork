import { describe, expect, test } from "vitest";
import { gatheringRsvpCommand, gatheringRsvpReference } from "../service/monthly-gathering-rsvp.ts";

const id = "0f1e2d3c-4b5a-4968-8776-655443322110";
const ref = gatheringRsvpReference(id);

describe("gathering RSVP courtesy", () => {
  test("please and thanks after an RSVP or withdrawal keep the choice", () => {
    expect(gatheringRsvpCommand(`RSVP GATHERING ${ref} 2 YES PLEASE`)).toEqual({ id, revision: 2, choice: "attending" });
    expect(gatheringRsvpCommand(`RSVP GATHERING ${ref} 2 YES WITH GROUPING, thanks`)).toEqual({ id, revision: 2, choice: "grouping" });
    expect(gatheringRsvpCommand(`WITHDRAW GATHERING ${ref} 2 please`)).toEqual({ id, revision: 2, choice: "withdrawn" });
    expect(gatheringRsvpCommand(`RSVP GATHERING ${ref} 2 YES`)).toEqual({ id, revision: 2, choice: "attending" });
  });
});

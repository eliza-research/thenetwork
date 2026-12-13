import { describe, expect, test } from "vitest";
import { gatheringRsvpCommand, gatheringRsvpReference } from "../service/monthly-gathering-rsvp.ts";

const id = "0f1e2d3c-4b5a-4968-8776-655443322110";
const ref = gatheringRsvpReference(id);

describe("gathering RSVP whitespace", () => {
  test("doubled and non-breaking spaces in the copied command still RSVP", () => {
    expect(gatheringRsvpCommand(`RSVP  GATHERING ${ref} 2 YES`)).toEqual({ id, revision: 2, choice: "attending" });
    expect(gatheringRsvpCommand(`RSVP\u00a0GATHERING\u00a0${ref}\u00a02\u00a0YES\u00a0WITH\u00a0GROUPING`))
      .toEqual({ id, revision: 2, choice: "grouping" });
    expect(gatheringRsvpCommand(`RSVP GATHERING ${ref} 2 YES`)).toEqual({ id, revision: 2, choice: "attending" });
  });
});

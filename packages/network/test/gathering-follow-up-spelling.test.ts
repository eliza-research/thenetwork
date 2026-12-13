import { describe, expect, test } from "vitest";
import { gatheringFollowupCommand, gatheringFollowupRequested } from "../service/monthly-gathering-followup.ts";
import { gatheringRsvpReference } from "../service/monthly-gathering-rsvp.ts";

const id = "0f1e2d3c-4b5a-4968-8776-655443322110";
const ref = gatheringRsvpReference(id);
const peer = "b".repeat(32);

describe("gathering follow-up spelling", () => {
  test("follow up as two words reads like follow-up", () => {
    expect(gatheringFollowupRequested(`gathering follow up ${ref} 2 ${peer} yes`)).toBe(true);
    expect(gatheringFollowupCommand(`gathering follow up ${ref} 2 ${peer} yes`))
      .toEqual({ id, revision: 2, kind: "preference", reference: peer, yes: true });
    expect(gatheringFollowupCommand(`gathering follow-up ${ref} 2 ${peer} no`))
      .toEqual({ id, revision: 2, kind: "preference", reference: peer, yes: false });
  });
});

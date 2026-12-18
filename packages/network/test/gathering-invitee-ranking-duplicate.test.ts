import { describe, expect, test } from "vitest";
import { rankGatheringInvitees, type GatheringPriorityEvidence } from "../service/monthly-gathering-rsvp.ts";

const evidence = (memberId: string, extra: Partial<GatheringPriorityEvidence> = {}): GatheringPriorityEvidence => ({
  memberId, eligible: true, newcomer: false, isolated: false, pendingSecondEncounter: false, ...extra,
});

describe("gathering invitee ranking", () => {
  test("a member with two evidence rows takes one invite slot, at their best rank", () => {
    const ranked = rankGatheringInvitees([
      evidence("a-known"),
      evidence("b-new", { newcomer: true }),
      evidence("a-known", { newcomer: true }),
      evidence("c-plain"),
    ]);
    expect(ranked).toEqual(["a-known", "b-new", "c-plain"]);
  });

  test("an ineligible row does not remove or duplicate an eligible member", () => {
    expect(rankGatheringInvitees([
      evidence("a-known"),
      evidence("a-known", { eligible: false }),
      evidence("b-out", { eligible: false }),
    ])).toEqual(["a-known"]);
  });
});

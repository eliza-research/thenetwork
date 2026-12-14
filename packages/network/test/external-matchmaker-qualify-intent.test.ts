import { describe, expect, test } from "vitest";
import { SimClock, type MemberId } from "@thenetwork/core";
import {
  ExternalMatchmakerRunner,
  type ExternalPlatformAdapter,
  type SparseMemberSourcingRequest,
} from "../service/external-matchmaker-runner.ts";

const START_MS = Date.UTC(2026, 11, 6, 16, 0, 0);

const adapter: ExternalPlatformAdapter = {
  channel: "hinge",
  supportedApps: ["slop"],
  scout: async () => [
    {
      channel: "hinge",
      platformCandidateId: "cand-1",
      externalHandle: "cand-1",
      firstName: "Maya",
      statedAge: 29,
      gender: "woman",
      city: "nyc",
      neighborhood: "Williamsburg",
      bioText: "Coffee, galleries, and long walks around the neighborhood.",
      interests: ["coffee"],
      mutualLike: true,
    },
  ],
  sendOutreach: async () => ({ ok: true, channel: "hinge", externalThreadId: "thread-1" }),
  sendFollowup: async externalThreadId => ({ ok: externalThreadId === "thread-1", channel: "hinge", externalThreadId }),
};

const request: SparseMemberSourcingRequest = {
  ticketId: "tkt-intent",
  appId: "slop",
  city: "nyc",
  memberId: "m-intent" as MemberId,
  memberFirstName: "Alex",
  memberAge: 30,
  memberGender: "man",
  memberSeeks: ["woman"],
  channels: ["hinge"],
};

async function tickWithReply(replyText: string) {
  const runner = new ExternalMatchmakerRunner({
    clock: new SimClock(START_MS),
    env: {
      PLATFORM_ENV: "dev",
      SIMULATION_MODE: "1",
      PLATFORM_HASH_KEY: "k".repeat(40),
      NETWORK_EXTERNAL_MATCHMAKER_AUTONOMOUS: "1",
    },
    adapters: [adapter],
  });
  return runner.runTick({
    requests: [request],
    onQualifyProspect: () => ({ replyText, confirmedAge: 29 }),
    onMemberReview: () => ({
      approved: true,
      meetupCompleted: true,
      memberQualityPositive: true,
      memberVouchedForOthers: true,
    }),
  });
}

describe("ExternalMatchmakerRunner qualification intent", () => {
  test.each([
    ["are you a bot or a scam?", "skepticism"],
    ["can you send a photo or instagram?", "photo_or_social_ask"],
    ["what about you, take you out instead?", "romantic_redirect"],
    ["hmm, not sure about this", "unclear"],
  ])("a %s reply (%s) is not a qualified yes", async (replyText, intent) => {
    const res = await tickWithReply(replyText);
    expect(res.outreachSent).toBe(1);
    expect(res.qualifiedCount).toBe(0);
    expect(res.memberProbedCount).toBe(0);
    expect(res.warmInvitesSent).toBe(0);
    expect(res.conversionsRecorded).toBe(0);
    expect(res.tombstonesCreated).toBe(0);
    expect(res.tickets[0]?.state).toBe("prospect_qualifying");
    expect(res.tickets[0]?.replyText).toBe(replyText);
    expect(res.tickets[0]?.memberProbeMessage).toBeUndefined();
    expect(res.tickets[0]?.warmInviteMessage).toBeUndefined();
    expect(res.blocked).toContainEqual(
      expect.objectContaining({ reason: "prospect_reply_not_accepted", detail: `intent=${intent}` }),
    );
  });

  test("an accepting reply still qualifies", async () => {
    const res = await tickWithReply("Yes, I'm 29 and open to grabbing coffee in Manhattan.");
    expect(res.simulatedReviews.map(review => [review.phase, review.decision.approver])).toEqual([
      ["brief_review", "JudgeApprover"], ["pair_review_desk", "JudgeApprover"], ["quality_gate", "JudgeApprover"],
    ]);
    expect(res.qualifiedCount).toBe(1);
    expect(res.memberProbedCount).toBe(1);
    expect(res.warmInvitesSent).toBe(1);
    expect(res.tickets[0]?.state).toBe("warm_invite");
  });
});

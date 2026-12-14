// A counter-offer ("next week instead") is not a yes to the proposed intro:
// parseYesNo returns "counter" for it, and the stub must not invite the other
// party or book anything on the back of it.
import { expect, test } from "vitest";
import type { Member, NetworkContext, Proposal } from "@thenetwork/core";
import { StubNetwork } from "../src/stubNetwork.ts";

const NOW = Date.UTC(2026, 0, 5, 18, 0); // 10:00 in San Francisco

function member(id: string, name: string): Member {
  return {
    id, name, homeCity: "sf", state: "normal", age: 30, joinedAt: NOW, unansweredProactive: 0,
    prefs: { categoriesOptIn: [], quietHours: [21, 9], romanceOptIn: false, formats: ["one_to_one"], maxTravelMinutes: 30, onlyWhenAsked: false },
  };
}

test("stub does not treat a counter-offer reply as a yes", async () => {
  const sent: { memberId: string; body: string; type?: string }[] = [];
  const meetings: unknown[] = [];
  const logs: { type: string; detail: Record<string, unknown> }[] = [];
  const members = [member("a", "Ada Lovelace"), member("b", "Grace Hopper")];
  const ctx: NetworkContext = {
    clock: { now: () => NOW },
    send(memberId, body, opts) {
      sent.push({ memberId, body, type: opts?.meta?.type });
      return { id: `m${sent.length}`, ts: NOW, direction: "outbound", channel: "sms", from: "network", to: memberId, memberId, body, status: "sent" };
    },
    snapshot: () => ({ now: NOW, members, facets: [], intents: [], presence: [], edges: [], recentProposals: [] }),
    recordProposal() {},
    recordMeeting(m) { meetings.push(m); return "meeting-1"; },
    recordBlock() {},
    log(type, detail) { logs.push({ type, detail }); },
  };
  const stub = new StubNetwork({ seed: 1, randomIntros: false });
  stub.init(ctx);
  const inbound = (memberId: string, body: string) =>
    stub.onInbound({ id: `${memberId}-${body}`, memberId, body, ts: NOW, channel: "sms" });

  // Onboard both members (join message, then the onboarding answer).
  for (const id of ["a", "b"]) { await inbound(id, "hi"); await inbound(id, "more hikes please"); }

  const proposal: Proposal = {
    id: "p1", kind: "intro", participants: ["a", "b"], alternates: [], objective: "one-to-one intro",
    city: "sf", window: { start: NOW, end: NOW + 4 * 86_400_000 }, score: 0.5, exploration: false,
    components: { fit: 0, mutualBenefit: 0, warmPath: 0, novelty: 0, timingFit: 0, activationCost: 0, interruptionCost: 0, load: 0, repetition: 0, socialRisk: 0, confidence: 0 },
    explanations: { a: "both into hiking", b: "both into hiking" }, generator: "test", createdAt: NOW,
  };
  stub.submitProposal(proposal);
  await stub.tick(NOW);
  // Pairs are asked one at a time: only Ada has the invite so far.
  expect(sent.filter(s => s.type === "proposal").map(s => s.memberId)).toEqual(["a"]);

  await inbound("a", "Maybe, but this week is packed. Next week instead?");

  // The counter-offer must not invite Grace or book a meeting.
  expect(sent.filter(s => s.type === "proposal").map(s => s.memberId)).toEqual(["a"]);
  expect(meetings).toEqual([]);
  expect(sent.some(s => s.memberId === "a" && s.body.includes("I'll check with them"))).toBe(false);
  expect(logs).toContainEqual({ type: "opportunity_closed", detail: { proposalId: "p1", reason: "countered" } });
});

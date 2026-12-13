import { expect, test } from "vitest";
import { DAY, isMinor } from "@thenetwork/core";
import cohort from "../../../data/synthetic/friendship-v1/cohort.json" with { type: "json" };
import { simulatedReviewJudge } from "../../engine/src/reviewJudge.ts";
import { Mini, START, type Spec } from "../../network/test/mini.ts";

test("friendship-v1 contacts approved peers only and a persistent staff stop closes every route", async () => {
  expect(new Date(START).toISOString().slice(0, 10)).toBe(cohort.asOf);
  const [seeker, ...others] = cohort.members;
  const connected = new Set<string>();
  for (const peer of others) {
    const pair = [seeker, peer];
    const eligible = cohort.eligiblePeersOfPeer16.includes(peer.id);
    if (eligible) expect(isMinor(seeker.trueAge) && peer.trueAge <= 18).toBe(true);
    for (const scenario of ["confirmed", "stopped", "pending-peer", "pending-seeker"]) {
      const members = pair.map(({ id, name, statedAge }): Spec => ({
        id, name, age: statedAge, area: "Greenpoint", interests: ["climbing", "hiking"], skills: ["belaying"],
        wants: [{ objective: "find a regular climbing partner", category: "hobby" }],
      }));
      const world = new Mini(members, { app: "friends", inlineJudge: simulatedReviewJudge({ exceptions: false }) });
      for (const { id, birthKey, ageConflict } of pair) {
        if (birthKey !== null) Object.assign(world.members.find(m => m.id === id)!, {
          birthKey, birthExact: true, ageConflict: !!ageConflict, teenBarred: false,
          ageCheckPassed: scenario !== (id === seeker.id ? "pending-seeker" : "pending-peer"),
        });
      }
      await world.onboard(seeker.id, peer.id);
      if (scenario === "stopped") {
        expect(world.net.stopTeenIntros("safety-test")).toEqual({ ok: true });
        world.restart();
      }
      const mark = world.mark();
      await world.say(seeker.id, "Can you find me a regular climbing partner?");
      await world.run(DAY);
      const messages = world.sent.slice(mark).filter(s => s.meta.proposalId || s.meta.probe?.key);
      if (!eligible || scenario !== "confirmed") {
        expect(messages, peer.id).toEqual([]);
        continue;
      }
      const approved = world.net.exportState().opps.find(o => o.participants.includes(peer.id) &&
        o.participants.includes(seeker.id) && o.review?.decision === "approve" && o.review.approver === "judge");
      expect(approved, peer.id).toBeDefined();
      if (messages.some(s => (s.meta.proposalId ?? s.meta.probe?.key) === approved?.id)) connected.add(peer.id);
    }
  }
  expect([...connected]).toEqual(cohort.eligiblePeersOfPeer16);
});

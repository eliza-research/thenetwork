import { expect, test } from "vitest";
import type { RunRecordInput } from "@thenetwork/core";
import { Projector } from "../src/projector.ts";
import { emptyCounters, Store } from "../src/store.ts";

function setup() {
  const start = 1_760_000_000_000;
  const day = 86_400_000;
  const store = new Store({
    mode: "game", label: "Synthetic", dataset: "Synthetic",
    capabilities: { canStep: true, canIntervene: true, hiddenTruth: true, readOnly: false },
  }, { now: start, start, day: 1, playing: false, speed: 0, waitingForPlayer: false });
  for (const id of ["a", "b"]) {
    store.upsertMember({ id, name: id, city: "nyc", joined: true, minor: false, state: "normal", counters: emptyCounters() });
  }
  const projector = new Projector(store);
  let time = start;
  const apply = (record: RunRecordInput) => projector.apply({ ...record, t: ++time });
  apply({
    type: "proposal", source: "network",
    proposal: {
      id: "intro-1", participants: ["a", "b"], kind: "intro", city: "nyc",
      alternates: [], objective: "Meet", score: 0, exploration: false, explanations: {}, generator: "network",
      createdAt: time, components: {
        fit: 0, mutualBenefit: 0, warmPath: 0, novelty: 0, timingFit: 0, activationCost: 0,
        interruptionCost: 0, load: 0, repetition: 0, socialRisk: 0, confidence: 0,
      },
    },
    oracle: { compatible: true, quality: 1, minEnjoyment: 1, flags: [], participants: {} },
  });
  return { start, day, store, apply };
}

test("rescheduling a booked meeting moves the one scheduled meeting instead of counting a new one", () => {
  const { start, day, store, apply } = setup();

  // The sim World deletes the old meeting and reports the moved one under a new
  // meetingId, carrying previousAt (packages/sim/src/world.ts scheduleMeeting).
  apply({ type: "meeting_scheduled", proposalId: "intro-1", meetingId: "mt1", participants: ["a", "b"], at: start + day, city: "nyc" });
  apply({ type: "meeting_scheduled", proposalId: "intro-1", meetingId: "mt2", participants: ["a", "b"], at: start + 2 * day, previousAt: start + day, city: "nyc" });
  apply({ type: "meeting_scheduled", proposalId: "intro-1", meetingId: "mt3", participants: ["a", "b"], at: start + 3 * day, previousAt: start + 2 * day, city: "nyc" });

  const shown = store.opps.get("intro-1")!;
  expect(shown.state).toBe("SCHEDULED");
  expect(shown.meetingAt).toBe(start + 3 * day);
  // One opportunity with a meeting time, as the real-mode count defines it
  // (sources/real.ts: opportunities where meeting_at is not null).
  expect(store.counts.meetingsScheduled).toBe(1);
  const meetingFeed = store.feed.filter(item => item.kind === "meeting").map(item => item.text);
  expect(meetingFeed).toHaveLength(3);
  expect(meetingFeed[0]).toContain("Meeting set");
  expect(meetingFeed[1]).toContain("Meeting rescheduled");
  expect(meetingFeed[2]).toContain("Meeting rescheduled");
});

test("a same-meetingId reschedule moves the stored meeting so a later drop notice still applies", () => {
  const { start, day, store, apply } = setup();

  // The real runtime records a reschedule under the same meetingId, set to the
  // proposalId (packages/network/service/runtime.ts), carrying previousAt.
  apply({ type: "meeting_scheduled", proposalId: "intro-1", meetingId: "intro-1", participants: ["a", "b"], at: start + day, city: "nyc" });
  apply({ type: "meeting_scheduled", proposalId: "intro-1", meetingId: "intro-1", participants: ["a", "b"], at: start + 2 * day, previousAt: start + day, city: "nyc" });

  const shown = store.opps.get("intro-1")!;
  expect(shown.meetingAt).toBe(start + 2 * day);
  expect(store.counts.meetingsScheduled).toBe(1);

  // bookingNotice resolves the notice through the stored meeting entry; if its
  // at stayed at previousAt, the notice would early-return and b would stay
  // confirmed instead of cancelled_with_notice.
  apply({
    type: "message", bookingNoticeMeetingId: "intro-1",
    msg: { id: "notice-b", direction: "inbound", ts: start + 1_000, memberId: "b", body: "I can't make it", status: "delivered" },
  });
  expect(shown.status.b).toBe("cancelled_with_notice");
});

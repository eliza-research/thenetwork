import { expect, test } from "vitest";
import { DAY, MINUTE, SimClock } from "@thenetwork/core";
import type { QueueOptions, QueueRow } from "../../blooio/src/outbound-queue.ts";
import type { SQL } from "../../core/src/runtime/postgres.ts";
import { BlooioAdapter } from "../service/channel.ts";
import type { NetworkRuntime } from "../service/runtime.ts";
import { meetupPivotDeliveryPrefix } from "../src/network.ts";
import { Mini } from "./mini.ts";

async function setupDisruptionPivot() {
  const sim = new Mini(
    [
      { id: "r1", name: "Iris Park", age: 29, area: "Mission", interests: ["coffee", "books"], skills: ["writing"], quietHours: [23, 7] },
      { id: "r2", name: "Owen Cruz", age: 32, area: "Hayes Valley", interests: ["coffee", "books"], skills: ["editing"], quietHours: [23, 7] },
    ],
    { city: "sf", engine: { cities: ["sf"] }, arrivalBriefs: true },
  );
  for (const m of sim.members) m.homeCity = "sf";
  for (const p of sim.presence) p.city = "sf";
  await sim.onboard("r1", "r2");
  const oppId = sim.propose(["r1", "r2"], { category: "social", objective: "Morning coffee chat" });
  await sim.runUntil(() => sim.net.opps.has(oppId), 2 * DAY);
  await sim.answerProbes(["r1", "r2"]);
  const opp = sim.net.opps.get(oppId)!;
  expect(opp.stage).toBe("scheduled");
  expect(opp.backupVenueId).toBeDefined();
  const backup = sim.net.venues.getVenue(opp.backupVenueId!)!;
  const meetingAt = Date.UTC(2026, 9, 6, 16, 10);
  const state = sim.net.exportState();
  state.opps.find(item => item.id === oppId)!.meetingAt = meetingAt;
  const meetupRow = state.meetups!.meetups.find(item => item.meetupId === oppId)!;
  meetupRow.startMs = meetingAt;
  meetupRow.backupVenueId = undefined;
  sim.net.importState(state);

  sim.members.find(m => m.id === "r2")!.prefs.quietHours = [0, 23];
  sim.clock.set(meetingAt - 12 * MINUTE);
  await sim.say("r1", "The cafe is closed today!");
  return { sim, oppId, backup, meetingAt };
}

test("a fallback venue disruption pivot syncs coordinator state and suppresses stale deferred notices", async () => {
  const afterClose = await setupDisruptionPivot();
  const closedMeetup = afterClose.sim.net.meetups.getMeetup(afterClose.oppId)!;
  expect(closedMeetup.activeVenueId).toBe(afterClose.backup.id);
  expect(closedMeetup.pivoted).toBe(true);
  expect(afterClose.sim.net.meetups.backupPivotNoticeCurrent(afterClose.oppId, afterClose.backup.id, "r2", afterClose.sim.clock.now())).toBe(true);

  const deferredPivot = afterClose.sim.net.exportState().deferred.find(
    d => d.memberId === "r2" && d.meta.proposalId === afterClose.oppId && d.meta.type === "venue_pivot" && /Quick pivot:/i.test(d.body),
  );
  expect(deferredPivot?.o.hook).toEqual({ t: "meetup_pivot", oppId: afterClose.oppId, venueId: afterClose.backup.id });

  const r2Mark = afterClose.sim.mark();
  afterClose.sim.members.find(m => m.id === "r2")!.prefs.quietHours = [23, 7];
  afterClose.sim.clock.set(afterClose.meetingAt + 50 * MINUTE);
  await afterClose.sim.net.tick(afterClose.sim.clock.now());
  const lateForR2 = afterClose.sim.sent.slice(r2Mark).filter(s => s.to === "r2" && s.meta.proposalId === afterClose.oppId && s.meta.type === "venue_pivot");
  expect(lateForR2).toEqual([]);

  const whileOpen = await setupDisruptionPivot();
  const openMark = whileOpen.sim.mark();
  whileOpen.sim.members.find(m => m.id === "r2")!.prefs.quietHours = [23, 7];
  whileOpen.sim.clock.set(whileOpen.meetingAt - 2 * MINUTE);
  await whileOpen.sim.net.tick(whileOpen.sim.clock.now());
  const deliveredForR2 = whileOpen.sim.sent.slice(openMark).filter(s => s.to === "r2" && s.meta.proposalId === whileOpen.oppId && s.meta.type === "venue_pivot");
  expect(deliveredForR2).toHaveLength(1);
  expect(deliveredForR2[0]!.body).toContain(whileOpen.backup.name);
  expect(deliveredForR2[0]!.body).not.toContain("don't have a verified backup");

  const exported = whileOpen.sim.net.exportState();
  const clock = new SimClock(whileOpen.meetingAt - 2 * MINUTE);
  const adapter = new BlooioAdapter({
    app: "ntwrk",
    from: "+14155550910",
    clock,
    log: () => {},
    provider: { kind: "sim", send: async req => ({ providerMessageId: `sim:${req.idempotencyKey}`, status: "sent" }) },
  });
  const fakeTx = ((strings: TemplateStringsArray) => {
    const query = strings.join("?").replace(/\s+/g, " ").trim().toLowerCase();
    if (query === "select state from network.network_state where app_id=? and id=?") return Promise.resolve([{ state: exported }]);
    return Promise.resolve([]);
  }) as unknown as SQL;
  (fakeTx as unknown as { array?: unknown }).array = () => [];
  adapter.attach({
    db: fakeTx,
    pg: { id: "ntwrk:sf" },
    city: "sf",
    instance: "test",
    outboundRecipientKey: (r: QueueRow) => r.to,
    view: { isCurrent: async () => true },
    capTake: () => true,
    capRelease: () => {},
  } as unknown as NetworkRuntime);
  const admit = (adapter.queue as unknown as { o: QueueOptions }).o.checks.admit!;
  const queuedRow = {
    id: `${meetupPivotDeliveryPrefix}${encodeURIComponent(whileOpen.backup.id)}:r2:1`,
    app: "ntwrk",
    memberId: "r2",
    oppId: whileOpen.oppId,
    to: "+14155550911",
    kind: "transactional",
    text: deliveredForR2[0]!.body,
    city: "sf",
  } as unknown as QueueRow;
  expect(await admit(queuedRow, fakeTx)).toEqual({ ok: true });
  clock.set(whileOpen.meetingAt + 50 * MINUTE);
  expect(await admit(queuedRow, fakeTx)).toEqual({ ok: false, reason: "backup_pivot_changed" });
});

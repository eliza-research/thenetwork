import { expect, test } from "vitest";
import { HOUR, MINUTE, SimClock } from "@thenetwork/core";
import type { SQL } from "../../core/src/runtime/postgres.ts";
import type { QueueOptions, QueueRow } from "../../blooio/src/outbound-queue.ts";
import { BlooioAdapter } from "../service/channel.ts";
import type { NetworkRuntime } from "../service/runtime.ts";
import { formatSilentPartnerVenueSwap } from "../src/copy.ts";
import { Mini } from "./mini.ts";

async function bookPair() {
  const sim = new Mini([
    { id: "v1", name: "Valerie Cho", age: 31, area: "SoHo", interests: ["coffee", "books"], quietHours: [23, 7] },
    { id: "v2", name: "Victor Reyes", age: 32, area: "SoHo", interests: ["coffee", "books"], quietHours: [23, 7] },
  ], { app: "friends", city: "nyc", plans: false, growth: false, arrivalBriefs: false });

  sim.verify("v1", "v2");
  await sim.onboard("v1", "v2");
  const oppId = sim.propose(["v1", "v2"]);
  await sim.answerProbes(["v1", "v2"]);
  const opp = sim.net.opps.get(oppId)!;
  expect(opp.stage).toBe("scheduled");
  const meetingAt = opp.meetingAt!;
  return { sim, oppId, meetingAt };
}

test("deferred venue-swap notice is suppressed at or after meeting start and delivered before it", async () => {
  const expired = await bookPair();
  expired.sim.members.find(m => m.id === "v2")!.prefs.quietHours = [0, 23];
  expired.sim.clock.set(expired.meetingAt - 2 * HOUR);
  await expired.sim.say("v1", "that spot is way too pricey for me");

  const deferredSwaps = expired.sim.net.exportState().deferred.filter(
    d => d.memberId === "v2" && d.o.hook?.t === "venue_swap" && d.o.hook.oppId === expired.oppId,
  );
  expect(deferredSwaps).toHaveLength(1);

  const lateMark = expired.sim.mark();
  expired.sim.members.find(m => m.id === "v2")!.prefs.quietHours = [23, 7];
  expired.sim.clock.set(expired.meetingAt + 5 * MINUTE);
  await expired.sim.net.tick(expired.sim.clock.now());

  const lateDelivered = expired.sim.sent.slice(lateMark).filter(
    m => m.to === "v2" && m.meta.proposalId === expired.oppId && m.meta.type === "scheduling",
  );
  expect(lateDelivered).toEqual([]);
  expect(expired.sim.net.exportState().deferred.filter(d => d.o.hook?.t === "venue_swap")).toEqual([]);

  const timely = await bookPair();
  timely.sim.members.find(m => m.id === "v2")!.prefs.quietHours = [0, 23];
  timely.sim.clock.set(timely.meetingAt - 2 * HOUR);
  await timely.sim.say("v1", "that spot is way too pricey for me");

  const timelyMark = timely.sim.mark();
  timely.sim.members.find(m => m.id === "v2")!.prefs.quietHours = [23, 7];
  timely.sim.clock.set(timely.meetingAt - 30 * MINUTE);
  await timely.sim.net.tick(timely.sim.clock.now());

  const timelyDelivered = timely.sim.sent.slice(timelyMark).filter(
    m => m.to === "v2" && m.meta.proposalId === timely.oppId && m.meta.type === "scheduling",
  );
  expect(timelyDelivered).toHaveLength(1);
  expect(timelyDelivered[0]!.body).toContain("Quick tweak for");
});

test("venue objection arriving at or after meeting start does not swap the venue or message the partner", async () => {
  const { sim, oppId, meetingAt } = await bookPair();
  const oppBefore = sim.net.opps.get(oppId)!;
  const originalVenueId = oppBefore.venueId;
  const originalVenue = oppBefore.venue;

  const mark = sim.mark();
  sim.clock.set(meetingAt + 10 * MINUTE);
  await sim.say("v1", "that place is too pricey, somewhere cheaper");

  const oppAfter = sim.net.opps.get(oppId)!;
  expect(oppAfter.venueId).toBe(originalVenueId);
  expect(oppAfter.venue).toBe(originalVenue);
  const partnerSwaps = sim.sent.slice(mark).filter(
    m => m.to === "v2" && m.meta.proposalId === oppId && m.meta.type === "scheduling",
  );
  expect(partnerSwaps).toEqual([]);
});

test("queued venue-swap notice is admitted before meeting start and refused at or after meeting start", async () => {
  const { sim, oppId, meetingAt } = await bookPair();
  sim.clock.set(meetingAt - 2 * HOUR);
  await sim.say("v1", "that spot is way too pricey for me");
  const exported = sim.net.exportState();
  const opp = exported.opps.find(o => o.id === oppId)!;
  expect(opp.stage).toBe("scheduled");

  const clock = new SimClock(meetingAt - 15 * MINUTE);
  const adapter = new BlooioAdapter({
    app: "friends",
    from: "+12125550940",
    clock,
    log: () => {},
    provider: { kind: "sim", send: async r => ({ providerMessageId: `sim:${r.idempotencyKey}`, status: "sent" }) },
  });
  const tx = ((parts: TemplateStringsArray) => {
    const sqlText = parts.join("?").replace(/\s+/g, " ").trim().toLowerCase();
    if (sqlText === "select state from network.network_state where app_id=? and id=?") return Promise.resolve([{ state: exported }]);
    return Promise.resolve([]);
  }) as unknown as SQL;
  (tx as unknown as { array?: unknown }).array = () => [];
  adapter.attach({
    db: tx,
    pg: { id: "friends:nyc" },
    city: "nyc",
    instance: "swap-test",
    outboundRecipientKey: (r: QueueRow) => r.to,
    view: { isCurrent: async () => true },
    capTake: () => true,
    capRelease: () => {},
  } as unknown as NetworkRuntime);

  const admit = (adapter.queue as unknown as { o: QueueOptions }).o.checks.admit!;
  const swapBody = formatSilentPartnerVenueSwap("Saturday at 11am", opp.venue!, { area: opp.venueArea });
  const row = {
    id: `venue-swap-expired:${oppId}:v2`,
    app: "friends",
    memberId: "v2",
    oppId,
    to: "+12125550942",
    kind: "transactional",
    text: swapBody,
    city: "nyc",
  } as unknown as QueueRow;

  expect(await admit(row, tx)).toEqual({ ok: true });
  clock.set(meetingAt);
  expect(await admit(row, tx)).toEqual({ ok: false, reason: "venue_swap_changed" });
  clock.set(meetingAt + 20 * MINUTE);
  expect(await admit(row, tx)).toEqual({ ok: false, reason: "venue_swap_changed" });
});

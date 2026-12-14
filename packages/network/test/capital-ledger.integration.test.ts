// spec/capitalLedger.md, "Story: Count what I contributed once and preserve its history"
import { expect, test } from "vitest";
import { DAY, SimClock } from "@thenetwork/core";
import type { CapitalEvent } from "../../capital/src/types.ts";
import { SQL } from "../../core/src/runtime/postgres.ts";
import { dropDb, migratedDb, pgAvailable } from "../../platform/test/pg.ts";
import { DryRunAdapter } from "../service/channel.ts";
import { NetworkService } from "../service/service.ts";

test.skipIf(!pgAvailable)("a restart replays the stored capital events into the same ledger, and a refused event is not stored", async () => {
  const url = await migratedDb("capital_ledger_replay");
  const sql = new SQL(url);
  const clock = new SimClock(Date.UTC(2026, 10, 16, 16));
  const replica = () => new NetworkService({
    url, clock, log: () => {}, photoStorage: null, adapter: () => new DryRunAdapter(() => {}),
    env: { PLATFORM_ENV: "dev" }, networks: [{ id: "friends:nyc", matchingEnabled: false }],
  });
  const first = replica();
  let restarted: NetworkService | undefined;
  const t0 = clock.now(), t1 = t0 + DAY, t2 = t0 + 2 * DAY;
  const joined = (member: string, t: number, vouchedBy?: string): CapitalEvent =>
    ({ id: `member_joined:${member}`, t, type: "member_joined", member, age: 30, ...(vouchedBy ? { vouchedBy } : {}) });
  try {
    await first.start();
    const rt = first.runtimes.get("friends:nyc")!;
    const commit = (events: CapitalEvent[]) => rt.unitOfWork(() => { rt.unit.capital.push(...events); });
    await commit([joined("cap_voucher", t0), joined("cap_provider", t0)]);
    await commit([joined("cap_invitee", t1, "cap_voucher"), { id: "member_activated:cap_invitee", t: t1, type: "member_activated", member: "cap_invitee" }]);
    await commit([{ id: "value_received:cap_invitee", t: t2, type: "value_received", member: "cap_invitee", with: ["cap_provider"], confirmedBy: ["cap_provider"] }]);
    const live = rt.capital.ledger.all().map(e => [e.member, e.category, e.amount]);
    expect(live).toContainEqual(["cap_voucher", "vouch", expect.any(Number)]);

    await commit([joined("cap_late", t0)]);
    expect(rt.capital.rejects().map(r => r.id)).toContain("member_joined:cap_late");
    expect(await sql`select id from network.capital_events where app_id = 'friends' and id = 'member_joined:cap_late'`).toEqual([]);

    const legacy = joined("cap_legacy", t0);
    await sql`insert into network.capital_events(app_id,id,type,member_id,t,event)
      values ('friends',${legacy.id},${legacy.type},'cap_legacy',${new Date(t0)},${legacy}),
             ('friends','broken','member_joined','broken',${new Date(t1)},'{}')`;
    restarted = replica();
    await restarted.start();
    const replayed = restarted.runtimes.get("friends:nyc")!.capital;
    expect(replayed.ledger.all().map(e => [e.member, e.category, e.amount])).toEqual(live);
    expect(replayed.rejects().map(item => item.id)).toEqual(["broken"]);
    expect(replayed.ledger.isEligible("cap_legacy")).toBe(true);
    expect(replayed.ledger.isEligible("cap_late")).toBe(false);

    // Live capital reader is wired into ConsentNetwork and reflects recorded capital across restarts.
    const liveRt = restarted.runtimes.get("friends:nyc")!;
    expect(liveRt.capital.capital).toBeDefined();
    const baseCap = liveRt.capital.capital!.vouchCapacity("cap_nobody", t2);
    const voucherCap = liveRt.capital.capital!.vouchCapacity("cap_voucher", t2);
    expect(voucherCap).toBeGreaterThan(baseCap);
    const beforeReach = liveRt.capital.capital!.organizingReach("cap_provider", t2);
    const beforeEffort = liveRt.capital.capital!.effort("cap_provider", t2);
    expect(beforeReach.max).toBeGreaterThanOrEqual(8);
    expect(beforeEffort.conciergeResearchDepth).toBeGreaterThanOrEqual(3);
    // Recording a confirmed abuse penalty immediately enforces the lever lock (vouchCapacity -> 0).
    await liveRt.unitOfWork(() => {
      liveRt.unit.capital.push(
        { id: "member_activated:cap_voucher", t: t2 + 500, type: "member_activated", member: "cap_voucher" },
        { id: "abuse:cap_voucher", t: t2 + 1000, type: "abuse_confirmed", member: "cap_voucher", kind: "spam" },
      );
    });
    expect(liveRt.capital.capital!.vouchCapacity("cap_voucher", t2 + 2000)).toBe(0);
    expect(liveRt.capital.capital!.organizingReach("cap_voucher", t2 + 2000).max).toBeLessThan(beforeReach.max);
  } finally {
    await first.close();
    await restarted?.close();
    await sql.close();
    await dropDb(url);
  }
}, 120_000);

test.skipIf(!pgAvailable)("capital eligibility follows committed events through a failed join, a retry, clock rollback and erasure", async () => {
  const url = await migratedDb("capital_commit_visibility");
  const sql = new SQL(url);
  const clock = new SimClock(Date.UTC(2026, 10, 16, 16));
  const replica = () => new NetworkService({
    url, clock, log: () => {}, photoStorage: null, adapter: () => new DryRunAdapter(() => {}),
    env: { PLATFORM_ENV: "dev" }, networks: [{ id: "friends:nyc", matchingEnabled: false }],
  });
  const first = replica(), second = replica();
  const joined = (member: string, age: number): CapitalEvent =>
    ({ id: `member_joined:${member}`, t: clock.now(), type: "member_joined", member, age });
  try {
    await first.start();
    await second.start();
    const primary = first.runtimes.get("friends:nyc")!;
    const peer = second.runtimes.get("friends:nyc")!;
    const commit = (event: CapitalEvent) => primary.unitOfWork(() => { primary.unit.capital.push(event); });
    await sql`alter table network.capital_events add constraint fail_adult_join check (member_id <> 'retry' or event->>'age' <> '30')`;
    await expect(commit(joined("retry", 30))).rejects.toThrow(/fail_adult_join/);
    expect.soft(primary.capital.ledger.isEligible("retry")).toBe(false);
    await commit(joined("retry", 16));
    expect.soft(primary.capital.ledger.isEligible("retry")).toBe(false);
    await commit(joined("lowered", 30));
    await peer.unitOfWork(() => {});
    expect.soft(peer.capital.ledger.isEligible("lowered")).toBe(true);
    await commit({ id: "underage", t: clock.now() - 1, type: "age_updated", member: "lowered", age: 16 });
    expect.soft(primary.capital.ledger.isEligible("lowered")).toBe(false);
    clock.advance(10);
    await commit(joined("corrected", 28));
    clock.advance(10);
    await commit({ id: "agree", type: "plan_accepted", member: "corrected", planId: "hike", kind: "intro",
      startsAt: clock.now() + 10, t: clock.now() });
    clock.advance(20);
    await commit({ id: "arrive", type: "plan_attended", member: "corrected", planId: "hike", counterparts: [],
      origin: "engine", verifiedBy: ["checkin"], publicVenue: true, t: clock.now() });
    expect(primary.capital.ledger.balance("corrected")).toBeGreaterThan(0);
    await commit({ id: "correction", type: "age_updated", member: "corrected", age: 16, t: clock.now() - 1 });
    clock.advance(10);
    await commit({ id: "restored", type: "age_updated", member: "corrected", age: 28, t: clock.now() });
    await peer.unitOfWork(() => {});
    for (const runtime of [primary, peer]) {
      expect.soft(runtime.capital.ledger.isEligible("corrected")).toBe(true);
      expect.soft(runtime.capital.ledger.balance("corrected")).toBe(0);
    }
    await commit(joined("erased", 30));
    await commit({ id: "member_joined:survivor", t: clock.now(), type: "member_joined", member: "survivor", age: 30, vouchedBy: "erased" });
    await peer.unitOfWork(() => {});
    expect.soft(peer.capital.ledger.isEligible("erased")).toBe(true);
    await sql`insert into network.matching_runs(id,app_id,at,engine_version,proposals,summary)
      values('private-search','friends',${new Date(clock.now())},'test',0,
        '{"searchOutcomes":[{"memberId":"erased","outcome":"empty"},{"memberId":"survivor","outcome":"budgeted"}]}')`;
    await primary.unitOfWork(() => { primary.unit.forget.add("erased"); });
    const [run] = await sql`select summary from network.matching_runs where id='private-search'`;
    expect(run?.summary.searchOutcomes).toEqual([{ memberId: "survivor", outcome: "budgeted" }]);
    const survivors = await sql`select event->>'vouchedBy' as voucher from network.capital_events where member_id='survivor'`;
    expect(survivors).toEqual([{ voucher: null }]);
    await peer.unitOfWork(() => {});
    for (const runtime of [primary, peer]) {
      expect.soft(runtime.capital.ledger.balance("corrected")).toBe(0);
      expect.soft(runtime.capital.ledger.isEligible("erased")).toBe(false);
      expect.soft(runtime.capital.ledger.isEligible("survivor")).toBe(true);
      expect.soft(runtime.capital.ledger.isEligible("lowered")).toBe(false);
    }
  } finally {
    await first.close();
    await second.close();
    await sql.close();
    await dropDb(url);
  }
}, 120_000);

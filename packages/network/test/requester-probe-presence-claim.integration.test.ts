import { expect, test } from "vitest";
import { DAY, HOUR, SimClock } from "@thenetwork/core";
import { plans } from "@thenetwork/engine";
import type { SendRequest } from "../../blooio/src/types.ts";
import { SQL } from "../../core/src/runtime/postgres.ts";
import { APPS } from "../../platform/src/apps.ts";
import { dropDb, migratedDb, pgAvailable } from "../../platform/test/pg.ts";
import { BlooioAdapter } from "../service/channel.ts";
import { NetworkService } from "../service/service.ts";
import { Mini, type Spec } from "./mini.ts";
import { holdEveryItem } from "../../engine/src/reviewJudge.ts";

// spec/probeDispatch.md, "Wait for the member's send window and current availability"
test.skipIf(!pgAvailable).each(["requester away", "requester present"] as const)(
  "a queued requester confirmation probe rechecks presence at claim (%s)", async scenario => {
    const url = await migratedDb("requester_probe_presence_claim");
    const sql = new SQL(url);
    const clock = new SimClock(Date.UTC(2026, 10, 16, 19));
    const app = APPS.friends;
    const appRuntime = "friends:nyc";
    const people = [{ name: "Ari", e164: "+12125550991" }, { name: "Bren", e164: "+12125550992" }];
    const calls: SendRequest[] = [];
    const adapter = new BlooioAdapter({ app: app.id, from: "+12125550990", clock, log: () => {}, provider: {
      kind: "sim", send: async request => {
        calls.push(request);
        return { providerMessageId: `sim:${request.idempotencyKey}`, status: "sent" };
      },
    } });
    const service = new NetworkService({ url, clock, log: () => {}, photoStorage: null, adapter, networks: [{ id: appRuntime }],
      env: { PLATFORM_ENV: "dev" }, network: { plans: false, growth: false } });
    try {
      await service.start();
      const rt = service.runtimes.get(appRuntime)!;
      const staff = { id: "fixture-staff", roles: ["safety" as const], grants: [{ role: "safety" as const, app: app.id }], via: "sso" as const };
      const members: Spec[] = [];
      for (const { name, e164 } of people) {
        const joined = await service.accounts.join(app, { e164, personId: null }, { firstName: name, age: 30, consent: { sms: true, wording: app.consent.text } });
        if (!joined.ok) throw new Error("Fixture join was refused");
        for (const check of ["age", "liveness"] as const) {
          expect(await service.verify(staff, rt, joined.membership.memberId, check, "pass", "fixture verification")).toEqual({ ok: true });
        }
        members.push({ id: joined.membership.memberId, name, age: 30 });
        await adapter.engaged(e164);
      }
      const [partner, requester] = members.map(m => m.id) as [string, string];
      const now = clock.now();
      const fixture = new Mini(members, { app: app.id, inlineJudge: holdEveryItem.inline, plans: false, growth: false });
      fixture.clock.set(now);
      fixture.verify(partner, requester);
      await fixture.onboard(partner, requester);
      const slots = [4, 5, 6].map(days => ({ start: now + days * DAY, end: now + days * DAY + 2 * HOUR }));
      const plan: plans.Plan = {
        id: "requester-presence-choices", city: "nyc", activityId: "bouldering", place: { name: "Brooklyn Boulders", area: "Gowanus" },
        window: slots[0]!, reviewedOptions: slots, invited: [partner, requester], alternates: [], partner: true,
        size: { min: 2, target: 2, max: 2 }, quorum: 2, probeDeadline: now + 2 * DAY,
        score: 0.6, u: {}, familiar: {}, createdAt: now, category: "hobby",
      };
      const { id: oppId } = fixture.net["submitPlan"](plan, now)!;
      const saved = fixture.net.exportState();
      const opp = saved.opps.find(o => o.id === oppId)!;
      const probeId = "requester-confirmation-probe";
      opp.stage = "probing";
      opp.requester = requester;
      opp.review = { queuedAt: now, deadline: now + DAY, decision: "approve", reviewer: "fixture-staff" };
      opp.status = [[partner, "available"], [requester, "probing"]];
      opp.contacted = [partner, requester];
      saved.members.find(m => m.id === requester)!.awaiting = { kind: "probe", oppId, probeReceiptId: probeId, at: now };
      await adapter.queue.setLineSafety("review");
      await rt.unitOfWork(net => {
        net.importState({ ...net.exportState(), members: saved.members, opps: saved.opps });
        rt.unit.sends.push({ id: probeId, memberId: requester, to: people[1]!.e164, body: "Still good to meet this week? Reply yes or no.",
          kind: "transactional", type: "probe", oppId, proactive: false, system: false, ts: now });
      });
      expect(await adapter.queue.statusOf(probeId)).toBe("retry_scheduled");
      clock.advance(HOUR);
      if (scenario === "requester away") {
        await sql`insert into network.presence (app_id, member_id, city, type, from_at, to_at)
          values (${app.id}, ${requester}, 'sf', 'temporary', ${new Date(now - DAY)}, ${new Date(now + 8 * DAY)})`;
      }
      await adapter.queue.setLineSafety(undefined);
      clock.advance(HOUR);
      await rt.deliver();
      await rt.deliver();
      const sent = scenario === "requester present";
      expect(await adapter.queue.statusOf(probeId)).toBe(sent ? "sent" : "suppressed_ineligible");
      expect(calls.filter(call => call.idempotencyKey === `tn:${probeId}`)).toHaveLength(sent ? 1 : 0);
    } finally {
      await service.close();
      await sql.close();
      await dropDb(url);
    }
  },
);

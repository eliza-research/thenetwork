import { expect, test } from "vitest";
import { DAY, HOUR, SimClock } from "@thenetwork/core";
import type { SendRequest } from "../../blooio/src/types.ts";
import { SQL } from "../../core/src/runtime/postgres.ts";
import { APPS } from "../../platform/src/apps.ts";
import { dropDb, migratedDb, pgAvailable } from "../../platform/test/pg.ts";
import { BlooioAdapter } from "../service/channel.ts";
import { NetworkService } from "../service/service.ts";
import { Mini, type Spec } from "./mini.ts";

// spec/emptyIntentFollowup.md, "A pending follow-up uses current permission and the same live
// statement": pausing, closing or expiring the intent ends the notice. spec/outboundAdmission.md,
// "Recheck a queued message at send time": a queued empty-intent follow-up goes out only while
// that same statement is still live.
test.skipIf(!pgAvailable).each(["current", "want closed", "want paused", "statement replaced", "already reported"] as const)(
  "a queued empty-intent follow-up rechecks the statement (%s)", async scenario => {
    const url = await migratedDb("empty_intent_claim");
    const sql = new SQL(url);
    const clock = new SimClock(Date.UTC(2026, 10, 16, 19));
    const app = APPS.friends;
    const appRuntime = "friends:nyc";
    const person = { name: "Ari", e164: "+12125550971" };
    const calls: SendRequest[] = [];
    const adapter = new BlooioAdapter({ app: app.id, from: "+12125550970", clock, log: () => {}, provider: {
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
      const joined = await service.accounts.join(app, { e164: person.e164, personId: null }, { firstName: person.name, age: 30, consent: { sms: true, wording: app.consent.text } });
      if (!joined.ok) throw new Error("Fixture join was refused");
      for (const check of ["age", "liveness"] as const) {
        expect(await service.verify(staff, rt, joined.membership.memberId, check, "pass", "fixture verification")).toEqual({ ok: true });
      }
      const id = joined.membership.memberId;
      await adapter.engaged(person.e164);
      await sql`update network.members set prefs = jsonb_set(prefs, '{categoriesOptIn}', '["social","hobby","events"]'::jsonb) where app_id = ${app.id} and id = ${id}`;
      const now = clock.now();
      const member: Spec = { id, name: person.name, age: 30, area: "Greenpoint", interests: ["climbing"], wants: [{ objective: "find climbing partners", category: "hobby" as const }] };
      const fixture = new Mini([member], { app: app.id, plans: false, growth: false });
      fixture.clock.set(now);
      fixture.verify(id);
      await fixture.onboard(id);
      const saved = fixture.net.exportState();
      const statedAt = now - 11 * DAY;
      const intentId = `${id}:li:climbing_partner`;
      const seeded = saved.members.find(m => m.id === id)!;
      seeded.learned = { ...seeded.learned, desires: [["climbing_partner", statedAt]] };
      seeded.joinedAt = statedAt;
      seeded.lastInbound = statedAt;
      seeded.outbound = 0;
      seeded.awaiting = undefined;
      seeded.openAskAt = undefined;
      seeded.askAt = undefined;
      seeded.emptyIntentNotices = undefined;
      const noticeId = `empty-intent:${id}:${statedAt}:2026-11-16:${encodeURIComponent(intentId)}`;
      const produce = () => rt.unitOfWork(net => {
        const producer = net as unknown as { sendEmptyIntentNotices(intents: unknown, results: unknown, at: number): void };
        producer.sendEmptyIntentNotices([{ id: intentId, memberId: id, createdAt: statedAt }],
          [{ memberId: id, intentId, reason: "no_candidates" }], clock.now());
      });
      await adapter.queue.setLineSafety("review");
      await rt.unitOfWork(net => {
        net.importState({ ...net.exportState(), matchingEnabled: true, members: saved.members, opps: saved.opps });
      });
      await produce();
      expect(await adapter.queue.statusOf(noticeId)).toBe("retry_scheduled");
      clock.advance(HOUR);
      await rt.unitOfWork(net => {
        const current = net.exportState();
        const m = current.members.find(x => x.id === id)!;
        expect(m.emptyIntentNotices?.[intentId]).toBe(statedAt);
        if (scenario === "want closed") m.intentControls = { "learned:climbing_partner": "CloseControl" };
        if (scenario === "want paused") m.intentControls = { "learned:climbing_partner": "PauseControl" };
        if (scenario === "statement replaced") m.learned = { ...m.learned, desires: [["climbing_partner", now - 2 * DAY]] };
        net.importState(current);
      });
      await adapter.queue.setLineSafety(undefined);
      clock.advance(HOUR);
      await rt.deliver();
      await rt.deliver();
      const sent = scenario === "current" || scenario === "already reported";
      expect(await adapter.queue.statusOf(noticeId)).toBe(sent ? "sent" : "suppressed_ineligible");
      expect(calls.filter(call => call.idempotencyKey === `tn:${noticeId}`)).toHaveLength(sent ? 1 : 0);
      if (scenario === "already reported") {
        await produce();
        await rt.deliver();
        expect(await adapter.queue.statusOf(noticeId)).toBe("sent");
        expect(calls.filter(call => call.idempotencyKey === `tn:${noticeId}`)).toHaveLength(1);
      }
    } finally {
      await service.close();
      await dropDb(url);
    }
  },
);

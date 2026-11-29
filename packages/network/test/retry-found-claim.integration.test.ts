import { expect, test } from "vitest";
import { DAY, HOUR, SimClock } from "@thenetwork/core";
import type { SendRequest } from "../../blooio/src/types.ts";
import { SQL } from "../../core/src/runtime/postgres.ts";
import { APPS } from "../../platform/src/apps.ts";
import { dropDb, migratedDb, pgAvailable } from "../../platform/test/pg.ts";
import { BlooioAdapter } from "../service/channel.ts";
import { NetworkService } from "../service/service.ts";
import { Mini, type Spec } from "./mini.ts";

// spec/memberRequest.md, "Only the member's pending request for a withdrawn desire closes":
// the member who withdrew the request hears no retry note. spec/outboundAdmission.md,
// "Recheck a queued message at send time": a queued retry note goes out only while the
// request it answers is still live.
test.skipIf(!pgAvailable).each(["current", "request withdrawn"] as const)(
  "a queued retry note rechecks the request (%s)", async scenario => {
    const url = await migratedDb("retry_found_claim");
    const sql = new SQL(url);
    const clock = new SimClock(Date.UTC(2026, 10, 16, 19));
    const app = APPS.friends;
    const appRuntime = "friends:nyc";
    const people = [
      { name: "Ari", e164: "+12125550971" },
      { name: "Bo", e164: "+12125550972" },
    ];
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
      const ids: string[] = [];
      for (const person of people) {
        const joined = await service.accounts.join(app, { e164: person.e164, personId: null }, { firstName: person.name, age: 30, consent: { sms: true, wording: app.consent.text } });
        if (!joined.ok) throw new Error("Fixture join was refused");
        for (const check of ["age", "liveness"] as const) {
          expect(await service.verify(staff, rt, joined.membership.memberId, check, "pass", "fixture verification")).toEqual({ ok: true });
        }
        ids.push(joined.membership.memberId);
        await adapter.engaged(person.e164);
      }
      const [a, b] = ids as [string, string];
      await sql`update network.members set prefs = jsonb_set(prefs, '{categoriesOptIn}', '["social","hobby","events"]'::jsonb) where app_id = ${app.id}`;
      const now = clock.now();
      const specs: Spec[] = [
        { id: a, name: "Ari", age: 30, area: "Greenpoint", interests: ["climbing"] },
        { id: b, name: "Bo", age: 32, area: "Greenpoint", interests: ["climbing"], skills: ["climbing_belay"], shareable: true, wants: [{ objective: "find a regular climbing partner", category: "hobby" as const }] },
      ];
      const fixture = new Mini(specs, { app: app.id, plans: false, growth: false });
      fixture.clock.set(now);
      fixture.verify(a, b);
      await fixture.onboard(a, b);
      await fixture.say(a, "Find me a climbing partner.");
      await fixture.net.tick(now);
      const saved = fixture.net.exportState();
      const opp = saved.opps.find(o => o.stage === "probing")!;
      expect(opp).toBeDefined();
      const noticeId = `retry-found:${opp.id}:${a}`;
      const body = "Good news: I may have found someone for what you asked about. Checking with them now.";
      await adapter.queue.setLineSafety("review");
      await rt.unitOfWork(net => {
        net.importState({ ...net.exportState(), members: saved.members, opps: saved.opps, requests: saved.requests });
        rt.unit.sends.push({ id: noticeId, memberId: a, to: people[0]!.e164, body, kind: "transactional",
          type: "info", oppId: opp.id, proactive: false, system: false, ts: now });
      });
      expect(await adapter.queue.statusOf(noticeId)).toBe("retry_scheduled");
      clock.advance(HOUR);
      if (scenario === "request withdrawn") {
        await rt.unitOfWork(net => {
          const current = net.exportState();
          for (const r of current.requests) if (r.oppId === opp.id) { r.withdrawn = true; r.closed = true; }
          net.importState(current);
        });
      }
      await adapter.queue.setLineSafety(undefined);
      clock.advance(HOUR);
      await rt.deliver();
      await rt.deliver();
      const sent = scenario === "current";
      expect(await adapter.queue.statusOf(noticeId)).toBe(sent ? "sent" : "suppressed_ineligible");
      expect(calls.filter(call => call.idempotencyKey === `tn:${noticeId}`)).toHaveLength(sent ? 1 : 0);
    } finally {
      await service.close();
      await dropDb(url);
    }
  },
);

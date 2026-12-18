import { expect, test } from "vitest";
import { DAY, HOUR, SimClock } from "@thenetwork/core";
import type { SendRequest } from "../../blooio/src/types.ts";
import { APPS } from "../../platform/src/apps.ts";
import { dropDb, migratedDb, pgAvailable } from "../../platform/test/pg.ts";
import { BlooioAdapter } from "../service/channel.ts";
import { NetworkService } from "../service/service.ts";
import { Mini, type Spec } from "./mini.ts";

test.skipIf(!pgAvailable).each(["current", "want closed", "want paused", "deadline moved", "request withdrawn"] as const)(
  "a queued standing renewal question rechecks the want (%s)", async scenario => {
    const url = await migratedDb("standing_renewal_claim");
    const clock = new SimClock(Date.UTC(2026, 10, 16, 19));
    const app = APPS.friendship;
    const appRuntime = "friendship:nyc";
    const person = { name: "Ari", e164: "+12125550991" };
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
      const joined = await service.accounts.join(app, { e164: person.e164, personId: null }, { firstName: person.name, age: 30, consent: { sms: true, wording: app.consent.text } });
      if (!joined.ok) throw new Error("Fixture join was refused");
      for (const check of ["age", "liveness"] as const) {
        expect(await service.verify(staff, rt, joined.membership.memberId, check, "pass", "fixture verification")).toEqual({ ok: true });
      }
      const id = joined.membership.memberId;
      await adapter.engaged(person.e164);
      const now = clock.now();
      const member: Spec = { id, name: person.name, age: 30, area: "Greenpoint", interests: ["climbing"], wants: [{ objective: "find climbing partners", category: "hobby" as const }] };
      const fixture = new Mini([member], { app: app.id, plans: false, growth: false });
      fixture.clock.set(now);
      fixture.verify(id);
      await fixture.onboard(id);
      const saved = fixture.net.exportState();
      const key = "learned:climbing_partner";
      const statedAt = now - 55 * DAY;
      const deadline = statedAt + 60 * DAY;
      const seeded = saved.members.find(m => m.id === id)!;
      seeded.learned = { ...seeded.learned, desires: [["climbing_partner", statedAt]] };
      seeded.renewalAsked = { [key]: deadline };
      const noticeId = `standing-renewal:${id}:${key}:${deadline}`;
      const body = "Still looking to find a regular climbing partner? Reply KEEP to keep looking, or CLOSE to stop.";
      await adapter.queue.setLineSafety("review");
      const request = { id: "renewal-request", memberId: id, at: statedAt, kind: "people" as const, category: "hobby" as const, desireId: "climbing_partner", tags: [] as string[] };
      await rt.unitOfWork(net => {
        net.importState({ ...net.exportState(), members: saved.members, opps: saved.opps, requests: [request] });
        rt.unit.sends.push({ id: noticeId, memberId: id, to: person.e164, body, kind: "proactive",
          type: "question", proactive: true, system: false, ts: now });
      });
      expect(await adapter.queue.statusOf(noticeId)).toBe("retry_scheduled");
      clock.advance(HOUR);
      await rt.unitOfWork(net => {
        const current = net.exportState();
        const m = current.members.find(x => x.id === id)!;
        if (scenario === "want closed") m.intentControls = { [key]: "CloseControl" };
        if (scenario === "want paused") m.intentControls = { [key]: "PauseControl" };
        if (scenario === "deadline moved") m.learned = { ...m.learned, desires: [["climbing_partner", now - 61 * DAY]] };
        if (scenario === "request withdrawn") current.requests = current.requests.map(r => ({ ...r, withdrawn: true, closed: true }));
        net.importState(current);
      });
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

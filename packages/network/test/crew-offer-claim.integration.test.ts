import { expect, test } from "vitest";
import { HOUR, SimClock } from "@thenetwork/core";
import type { SendRequest } from "../../blooio/src/types.ts";
import { APPS } from "../../platform/src/apps.ts";
import { dropDb, migratedDb, pgAvailable } from "../../platform/test/pg.ts";
import { BlooioAdapter } from "../service/channel.ts";
import { NetworkService } from "../service/service.ts";
import { copy } from "../src/copy.ts";
import { Mini, type Spec } from "./mini.ts";

const SCENARIOS = [
  "current",
  "resolved",
  "answered",
  "blocked",
  "avoid",
  "watch",
  "minor",
  "db_edge_blocked",
  "db_edge_avoid",
  "db_person_block",
  "db_peer_banned",
  "db_staff_held",
  "db_report_held",
  "db_minor_signal",
  "db_under18_birth_date",
  "db_age_null",
] as const;

test.skipIf(!pgAvailable).each(SCENARIOS)(
  "a queued crew offer rechecks the offer at claim (%s)", async scenario => {
    const url = await migratedDb("crew_offer_claim");
    const clock = new SimClock(Date.UTC(2026, 10, 16, 19));
    const app = APPS.friendship;
    const appRuntime = "friendship:nyc";
    const people = [
      { name: "Ari", e164: "+12125550981" },
      { name: "Bren", e164: "+12125550982" },
      { name: "Cory", e164: "+12125550983" },
      { name: "Dee", e164: "+12125550984" },
    ];
    const calls: SendRequest[] = [];
    const adapter = new BlooioAdapter({ app: app.id, from: "+12125550980", clock, log: () => {}, provider: {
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
      const personIds: string[] = [];
      for (const { name, e164 } of people) {
        const joined = await service.accounts.join(app, { e164, personId: null }, { firstName: name, age: 30, consent: { sms: true, wording: app.consent.text } });
        if (!joined.ok) throw new Error("Fixture join was refused");
        for (const check of ["age", "liveness"] as const) {
          expect(await service.verify(staff, rt, joined.membership.memberId, check, "pass", "fixture verification")).toEqual({ ok: true });
        }
        members.push({ id: joined.membership.memberId, name, age: 30, area: "Greenpoint", interests: ["climbing"] });
        personIds.push(joined.membership.personId);
        await adapter.engaged(e164);
      }
      const ids = members.map(m => m.id) as [string, string, string, string];
      const recipient = ids[1];
      const now = clock.now();
      const fixture = new Mini(members, { app: app.id, plans: false, growth: false });
      fixture.clock.set(now);
      fixture.verify(...ids);
      await fixture.onboard(...ids);
      const saved = fixture.net.exportState();
      const crewId = "crew_fixture01";
      const offer = {
        crew: { id: crewId, activityId: "climbing", city: "nyc" as const, members: [...ids], cadenceDays: 7,
          hostRotation: [...ids], sessions: [], handedOff: false, slot: { start: now } },
        planId: "plan_fixture", at: now, offered: [...ids], yes: [] as string[], no: [] as string[],
      };
      const noticeId = `crew-offer:${crewId}:${recipient}:1`;
      await adapter.queue.setLineSafety("review");
      await rt.unitOfWork(net => {
        net.importState({ ...net.exportState(), members: saved.members,
          plans: { ...saved.plans!, crewOffers: [offer] } });
        rt.unit.sends.push({ id: noticeId, memberId: recipient, to: people[1]!.e164, body: copy.crewOffer("climbing"),
          kind: "transactional", type: "crew_offer", proactive: false, system: false, ts: now });
      });
      expect(await adapter.queue.statusOf(noticeId)).toBe("retry_scheduled");
      clock.advance(HOUR);
      await rt.unitOfWork(net => {
        const current = net.exportState();
        const open = current.plans!.crewOffers[0]!;
        if (scenario === "resolved") open.resolved = true;
        if (scenario === "answered") open.yes = [recipient];
        if (scenario === "blocked") current.blocks.push([ids[0], recipient].sort().join("|"));
        if (scenario === "avoid") current.avoid.push([recipient, ids[2]].sort().join("|"));
        if (scenario === "watch") current.trust.push({ id: recipient, score: 3, level: "watch", events: [], reportsFrom: [], blocksMade: [] });
        if (scenario === "minor") current.members.find(m => m.id === ids[3])!.minor = true;
        net.importState(current);
      });
      if (scenario === "db_edge_blocked") {
        await rt.db`insert into network.edges (app_id, from_id, to_id, type) values (${app.id}, ${ids[0]}, ${recipient}, 'blocked')`;
      }
      if (scenario === "db_edge_avoid") {
        await rt.db`insert into network.edges (app_id, from_id, to_id, type) values (${app.id}, ${recipient}, ${ids[2]}, 'avoid')`;
      }
      if (scenario === "db_person_block") {
        await rt.db`insert into platform.person_blocks (from_person, to_person, origin_app, at)
          values (${personIds[0]!}::uuid, ${personIds[1]!}::uuid, ${app.id}, ${new Date(clock.now())})`;
      }
      if (scenario === "db_peer_banned") {
        await rt.db`insert into platform.bans (id, scope, person_id, reason, banned_by)
          values ('ban_crew_peer', 'person', ${personIds[2]!}::uuid, 'fixture', 'fixture-staff')`;
      }
      if (scenario === "db_staff_held") {
        await rt.db`insert into platform.staff_safety_holds (person_id, app_id, decision_id, held_at)
          values (${personIds[1]!}::uuid, ${app.id}, gen_random_uuid(), ${new Date(clock.now())})`;
      }
      if (scenario === "db_report_held") {
        await rt.db`insert into platform.report_safety_carryovers (app_id, origin_runtime_id, report_id, person_id)
          values (${app.id}, ${appRuntime}, 'report_crew_01', ${personIds[2]!}::uuid)`;
      }
      if (scenario === "db_minor_signal") {
        await rt.db`insert into platform.person_minor_signals (person_id, at)
          values (${personIds[3]!}::uuid, ${new Date(clock.now())})`;
      }
      if (scenario === "db_under18_birth_date") {
        await rt.db`update platform.people set birth_date = 20100315, birth_lower = 20100314, birth_upper = 20100315, birth_youngest = 20100315
          where id = ${personIds[3]!}::uuid`;
      }
      if (scenario === "db_age_null") {
        await rt.db`update network.members set age = null where app_id = ${app.id} and id = ${ids[3]}`;
        await rt.db`update platform.people set lowest_age = null, birth_date = null, birth_lower = null, birth_upper = null, birth_youngest = null
          where id = ${personIds[3]!}::uuid`;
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

import { expect, test } from "vitest";
import { DAY, HOUR, SimClock } from "@thenetwork/core";
import type { EngineAsk } from "@thenetwork/engine";
import type { SendRequest } from "../../blooio/src/types.ts";
import { SQL } from "../../core/src/runtime/postgres.ts";
import { APPS } from "../../platform/src/apps.ts";
import { dropDb, migratedDb, pgAvailable } from "../../db/test/pg.ts";
import { BlooioAdapter } from "../service/channel.ts";
import { NetworkService } from "../service/service.ts";
import { copy } from "../src/copy.ts";
import { reengagementDeliveryPrefix } from "../../core/src/generated/outreachPolicy.ts";
import { interruptionFeedbackKey } from "../src/interruption-feedback.ts";
import { weeklyCheckinDeliveryPrefix } from "../src/network.ts";
import { Mini, type Spec } from "./mini.ts";

test.skipIf(!pgAvailable)(
  "queued proactive, question, and crew-offer admissions recheck canonical age, ban, minor-signal, age-check, and quarantine authority at claim time",
  async () => {
    const url = await migratedDb("proactive_admission_safety");
    const sql = new SQL(url);
    const clock = new SimClock(Date.UTC(2026, 10, 16, 19));
    const app = APPS.friendship;
    const appRuntime = "friendship:nyc";
    const calls: SendRequest[] = [];
    const adapter = new BlooioAdapter({
      app: app.id,
      from: "+12125550900",
      clock,
      log: () => {},
      provider: {
        kind: "sim",
        send: async request => {
          calls.push(request);
          return { providerMessageId: `sim:${request.idempotencyKey}`, status: "sent", acceptedAt: clock.now() };
        },
      },
    });
    const service = new NetworkService({
      url,
      clock,
      log: () => {},
      photoStorage: null,
      adapter,
      networks: [{ id: appRuntime }],
      env: { PLATFORM_ENV: "dev" },
      network: { plans: false, growth: false },
    });
    try {
      await service.start();
      const rt = service.runtimes.get(appRuntime)!;
      const staff = { id: "fixture-staff", roles: ["safety" as const], grants: [{ role: "safety" as const, app: app.id }], via: "sso" as const };
      const rosterSpec = [
        { key: "renewalMinorSignal", name: "Ari", e164: "+12125550901" },
        { key: "renewalAgeNull", name: "Bea", e164: "+12125550902" },
        { key: "emptyIntentQuarantine", name: "Cal", e164: "+12125550903" },
        { key: "surveyAgeConflict", name: "Dee", e164: "+12125550904" },
        { key: "reengageQuarantine", name: "Eli", e164: "+12125550905" },
        { key: "weeklyAgeFail", name: "Fay", e164: "+12125550906" },
        { key: "engineMinorSignal", name: "Gus", e164: "+12125550907" },
        { key: "crewAgeFail", name: "Hal", e164: "+12125550908" },
        { key: "crewPeer", name: "Ira", e164: "+12125550909" },
        { key: "control", name: "Jon", e164: "+12125550910" },
      ] as const;
      type RoleKey = typeof rosterSpec[number]["key"];
      const byKey = {} as Record<RoleKey, { id: string; personId: string; e164: string; name: string }>;
      const specs: Spec[] = [];
      for (const p of rosterSpec) {
        const joined = await service.accounts.join(app, { e164: p.e164, personId: null }, {
          firstName: p.name,
          age: 30,
          consent: { sms: true, wording: app.consent.text },
        });
        if (!joined.ok) throw new Error(`Fixture join refused for ${p.name}: ${joined.error}`);
        for (const check of ["age", "liveness"] as const) {
          expect(await service.verify(staff, rt, joined.membership.memberId, check, "pass", "fixture verification")).toEqual({ ok: true });
        }
        await adapter.engaged(p.e164);
        byKey[p.key] = { id: joined.membership.memberId, personId: joined.membership.personId, e164: p.e164, name: p.name };
        specs.push({ id: joined.membership.memberId, name: p.name, age: 30, area: "Greenpoint", interests: ["climbing"] });
      }
      await sql`update network.members set prefs = jsonb_set(prefs, '{categoriesOptIn}', '["social","hobby","events"]'::jsonb)
        where app_id = ${app.id} and id = ${byKey.emptyIntentQuarantine.id}`;

      const now = clock.now();
      const fixture = new Mini(specs, { app: app.id, plans: false, growth: false });
      fixture.clock.set(now);
      fixture.verify(...specs.map(s => s.id));
      await fixture.onboard(...specs.map(s => s.id));
      const saved = fixture.net.exportState();

      const statedAt = now - 55 * DAY;
      const deadline = statedAt + 60 * DAY;
      const renewalKey = "learned:climbing_partner";
      const renewalBody = "Still looking to find a regular climbing partner? Reply KEEP to keep looking, or CLOSE to stop.";
      const requests: typeof saved.requests = [];
      for (const k of ["renewalMinorSignal", "renewalAgeNull", "control"] as const) {
        const id = byKey[k].id;
        const m = saved.members.find(x => x.id === id)!;
        m.learned = { ...m.learned, desires: [["climbing_partner", statedAt]] };
        m.renewalAsked = { [renewalKey]: deadline };
        requests.push({ id: `req-${k}`, memberId: id, at: statedAt, kind: "people", category: "hobby", desireId: "climbing_partner", tags: [] });
      }

      const emptyStatedAt = now - 11 * DAY;
      const emptyIntentId = `${byKey.emptyIntentQuarantine.id}:li:climbing_partner`;
      const emptyMember = saved.members.find(x => x.id === byKey.emptyIntentQuarantine.id)!;
      emptyMember.learned = { ...emptyMember.learned, desires: [["climbing_partner", emptyStatedAt]] };
      emptyMember.joinedAt = emptyStatedAt;
      emptyMember.lastInbound = emptyStatedAt;
      emptyMember.outbound = 0;
      emptyMember.awaiting = undefined;
      emptyMember.openAskAt = undefined;
      emptyMember.askAt = undefined;
      emptyMember.emptyIntentNotices = undefined;

      const surveyOppId = "opp_survey_fixture";
      const surveyMember = saved.members.find(x => x.id === byKey.surveyAgeConflict.id)!;
      surveyMember.awaiting = undefined;
      surveyMember.openAskAt = undefined;
      surveyMember.pendingSafety = undefined;
      surveyMember.interruptionSurvey = { opportunityId: surveyOppId, answeredAt: now - 25 * HOUR, sentAt: now };

      const reengageMember = saved.members.find(x => x.id === byKey.reengageQuarantine.id)!;
      reengageMember.onlyWhenAsked = false;
      reengageMember.reengaged = false;
      reengageMember.lastInbound = now - 20 * DAY;
      reengageMember.lastAskAt = now - 20 * DAY;
      reengageMember.heldHighAt = 0;

      const weeklyMember = saved.members.find(x => x.id === byKey.weeklyAgeFail.id)!;
      weeklyMember.weekly = true;
      weeklyMember.onlyWhenAsked = false;

      const crewId = "crew_agefail_fixture";
      const crewOffer = {
        crew: {
          id: crewId,
          activityId: "climbing",
          city: "nyc" as const,
          members: [byKey.crewAgeFail.id, byKey.crewPeer.id],
          cadenceDays: 7,
          hostRotation: [byKey.crewAgeFail.id, byKey.crewPeer.id],
          sessions: [],
          handedOff: false,
          slot: { start: now },
        },
        planId: "plan_crew_agefail",
        at: now,
        offered: [byKey.crewAgeFail.id, byKey.crewPeer.id],
        yes: [] as string[],
        no: [] as string[],
      };

      const noticeIds = {
        renewalMinorSignal: `standing-renewal:${byKey.renewalMinorSignal.id}:${renewalKey}:${deadline}`,
        renewalAgeNull: `standing-renewal:${byKey.renewalAgeNull.id}:${renewalKey}:${deadline}`,
        control: `standing-renewal:${byKey.control.id}:${renewalKey}:${deadline}`,
        emptyIntentQuarantine: `empty-intent:${byKey.emptyIntentQuarantine.id}:${emptyStatedAt}:2026-11-16:${encodeURIComponent(emptyIntentId)}`,
        surveyAgeConflict: interruptionFeedbackKey(app.id, byKey.surveyAgeConflict.id, surveyOppId),
        reengageQuarantine: `${reengagementDeliveryPrefix}${byKey.reengageQuarantine.id}:1`,
        weeklyAgeFail: `${weeklyCheckinDeliveryPrefix}${byKey.weeklyAgeFail.id}:1`,
        crewAgeFail: `crew-offer:${crewId}:${byKey.crewPeer.id}:1`,
      };

      await adapter.queue.setLineSafety("review");
      const questionText = "What activity would you like to try next?";
      await rt.unitOfWork(net => {
        net.importState({
          ...net.exportState(),
          matchingEnabled: true,
          members: saved.members,
          opps: saved.opps,
          requests,
          plans: { ...saved.plans!, crewOffers: [crewOffer] },
        });
        for (const k of ["renewalMinorSignal", "renewalAgeNull", "control"] as const) {
          rt.unit.sends.push({
            id: noticeIds[k],
            memberId: byKey[k].id,
            to: byKey[k].e164,
            body: renewalBody,
            kind: "proactive",
            type: "question",
            proactive: true,
            system: false,
            ts: now,
          });
        }
        (net as unknown as { sendEmptyIntentNotices(intents: unknown, results: unknown, at: number): void }).sendEmptyIntentNotices(
          [{ id: emptyIntentId, memberId: byKey.emptyIntentQuarantine.id, objective: "find climbing partners", category: "hobby", createdAt: emptyStatedAt }],
          [{ memberId: byKey.emptyIntentQuarantine.id, intentId: emptyIntentId, reason: "no_candidates" }],
          now,
        );
        rt.unit.sends.push({
          id: noticeIds.surveyAgeConflict,
          memberId: byKey.surveyAgeConflict.id,
          to: byKey.surveyAgeConflict.e164,
          body: "Was that invitation worth interrupting your day?",
          kind: "proactive",
          type: "question",
          proactive: true,
          system: false,
          ts: now,
        });
        rt.unit.sends.push({
          id: noticeIds.reengageQuarantine,
          memberId: byKey.reengageQuarantine.id,
          to: byKey.reengageQuarantine.e164,
          body: "Hey, still up for meeting people?",
          kind: "proactive",
          type: "question",
          proactive: true,
          system: false,
          ts: now,
        });
        rt.unit.sends.push({
          id: noticeIds.weeklyAgeFail,
          memberId: byKey.weeklyAgeFail.id,
          to: byKey.weeklyAgeFail.e164,
          body: "What's your week like?",
          kind: "proactive",
          type: "checkin",
          proactive: true,
          system: false,
          ts: now,
        });
        (net as unknown as { sendAsks(asks: EngineAsk[], at: number): void }).sendAsks([{
          kind: "ask",
          id: `fixture:${byKey.engineMinorSignal.id}`,
          memberId: byKey.engineMinorSignal.id,
          reason: "few_facets",
          question: questionText,
          createdAt: now,
        }], now);
        rt.unit.sends.push({
          id: noticeIds.crewAgeFail,
          memberId: byKey.crewPeer.id,
          to: byKey.crewPeer.e164,
          body: copy.crewOffer("climbing"),
          kind: "transactional",
          type: "crew_offer",
          proactive: false,
          system: false,
          ts: now,
        });
      });

      const [engineRow] = await sql<{ id: string }[]>`select id from network.messages
        where app_id=${app.id} and member_id=${byKey.engineMinorSignal.id} and direction='outbound'
          and type='question' and body like ${`%${questionText}%`}`;
      expect(engineRow?.id).toBeTruthy();
      const allIds = { ...noticeIds, engineMinorSignal: engineRow!.id };
      for (const id of Object.values(allIds)) {
        expect(await adapter.queue.statusOf(id), id).toBe("retry_scheduled");
      }

      // Mutate canonical DB safety/age authority while the rows wait in the outbound queue,
      // without reloading the runtime's in-memory snapshot.
      clock.advance(HOUR);
      const mutationAt = new Date(clock.now());
      await rt.db`insert into platform.person_minor_signals (person_id, at)
        values (${byKey.renewalMinorSignal.personId}::uuid, ${mutationAt}),
               (${byKey.engineMinorSignal.personId}::uuid, ${mutationAt})`;
      await rt.db`update network.members set age = null where app_id = ${app.id} and id = ${byKey.renewalAgeNull.id}`;
      await rt.db`update platform.people set lowest_age = null, birth_date = null, birth_lower = null, birth_upper = null, birth_youngest = null
        where id = ${byKey.renewalAgeNull.personId}::uuid`;
      await rt.db`insert into platform.person_safety_quarantine (person_id, reason, origin_app, active, created_at)
        values (${byKey.emptyIntentQuarantine.personId}, 'safety_review', ${app.id}, true, ${clock.now()}),
               (${byKey.reengageQuarantine.personId}, 'safety_review', ${app.id}, true, ${clock.now()})`;
      await rt.db`update platform.people set birth_date = 19980101, birth_lower = 19980101, birth_upper = 20020101, birth_youngest = 20020101
        where id = ${byKey.surveyAgeConflict.personId}::uuid`;
      for (const k of ["weeklyAgeFail", "crewAgeFail"] as const) {
        await rt.db`insert into network.facets (id, app_id, member_id, kind, value, tags, privacy_scope, provenance, confidence, source, status)
          values (${`${byKey[k].id}:verify:age:fail`}, ${app.id}, ${byKey[k].id}, 'fact', 'age check failed',
            array['verify:age:fail']::text[], 'agent_private', 'vouched', 1, 'staff', 'confirmed')`;
      }

      await adapter.queue.setLineSafety(undefined);
      clock.advance(HOUR);
      await rt.deliver();
      await rt.deliver();

      expect(await adapter.queue.statusOf(allIds.control)).toBe("sent");
      expect(calls.filter(c => c.idempotencyKey === `tn:${allIds.control}`)).toHaveLength(1);

      for (const k of [
        "renewalMinorSignal",
        "renewalAgeNull",
        "emptyIntentQuarantine",
        "surveyAgeConflict",
        "reengageQuarantine",
        "weeklyAgeFail",
        "engineMinorSignal",
        "crewAgeFail",
      ] as const) {
        expect(await adapter.queue.statusOf(allIds[k]), k).toBe("suppressed_ineligible");
        expect(calls.filter(c => c.idempotencyKey === `tn:${allIds[k]}`), k).toHaveLength(0);
      }
    } finally {
      await service.close();
      await sql.close();
      await dropDb(url);
    }
  },
  120_000,
);

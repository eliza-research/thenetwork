import { expect, test } from "vitest";
import { DAY, HOUR, SimClock } from "@thenetwork/core";
import { TURN_PATH, type TurnRequest, type TurnResponse } from "../../core/src/svc/contract.ts";
import { svcSign } from "../../core/src/svc/svc-auth.ts";
import { brandOf, copyFor } from "../src/copy.ts";
import type { SendRequest } from "../../blooio/src/types.ts";
import { SQL } from "../../core/src/runtime/postgres.ts";
import { APPS } from "../../platform/src/apps.ts";
import { dropDb, migratedDb, pgAvailable } from "../../platform/test/pg.ts";
import { BlooioAdapter } from "../service/channel.ts";
import { NetworkService } from "../service/service.ts";
import { Mini, type Spec } from "./mini.ts";
import { holdEveryItem } from "../../engine/src/reviewJudge.ts";

test.skipIf(!pgAvailable).each([
  ["roster unchanged", "proactive", "friends"], ["roster changed", "proactive", "friends"], ["roster changed", "transactional", "friends"],
  ["pending", "proactive", "friends"], ["refused", "proactive", "friends"], ["declined", "proactive", "friends"],
  ["early yes", "proactive", "friends"], ["early no", "proactive", "ntwrk"],
] as const)(
  "a queued one-to-one probe goes out only for its roster (%s, %s, %s)", async (scenario, kind, appId) => {
    const url = await migratedDb("probe_roster_queue");
    const sql = new SQL(url);
    const clock = new SimClock(Date.UTC(2026, 10, 16, 19));
    const app = APPS[appId];
    const appRuntime = `${app.id}:nyc`;
    const secret = "synthetic-probe-roster-queue-turn-fixture";
    const people = [{ name: "Ari", e164: "+12125550781" }, { name: "Bren", e164: "+12125550782" }, { name: "Cato", e164: "+12125550783" }];
    const calls: SendRequest[] = [];
    const adapter = new BlooioAdapter({ app: app.id, from: "+12125550780", clock, log: () => {}, provider: {
      kind: "sim", send: async request => {
        calls.push(request);
        return { providerMessageId: `sim:${request.idempotencyKey}`, status: "sent" };
      },
    } });
    const service = new NetworkService({ url, clock, log: () => {}, photoStorage: null, adapter, networks: [{ id: appRuntime }],
      env: { PLATFORM_ENV: "dev", SERVICE_TURN_SECRET: secret }, network: { plans: false, growth: false } });
    const turn = async (messageId: string, text: string, receivedAt = clock.now()) => {
      const input: TurnRequest = { app: app.id, channel: "blooio", from: people[0]!.e164, messageId, text, transport: "imessage", receivedAt, to: null };
      const body = JSON.stringify(input);
      const signed = await svcSign(secret, { id: messageId, path: TURN_PATH, method: "POST", body, nowS: Math.floor(clock.now() / 1000) });
      const res = await service.fetch(new Request(`http://localhost${TURN_PATH}`, { method: "POST", headers: { "content-type": "application/json", ...signed }, body }));
      expect(res.status).toBe(200);
      return await res.json() as TurnResponse;
    };
    try {
      await service.start();
      const rt = service.runtimes.get(appRuntime)!;
      const staff = { id: "fixture-staff", roles: ["safety" as const], grants: [{ role: "safety" as const, app: app.id }], via: "sso" as const };
      const members: Spec[] = [];
      for (const { name, e164 } of people) {
        const invitation = app.id === "ntwrk" ? await service.accounts.invite(app, e164) : undefined;
        const joined = await service.accounts.join(app, { e164, personId: invitation?.personId ?? null }, { firstName: name, age: 30, consent: { sms: true, wording: app.consent.text } });
        if (!joined.ok) throw new Error("Fixture join was refused");
        for (const check of ["age", "liveness"] as const) {
          expect(await service.verify(staff, rt, joined.membership.memberId, check, "pass", "fixture verification")).toEqual({ ok: true });
        }
        members.push({ id: joined.membership.memberId, name, age: 30 });
        await adapter.engaged(e164);
      }
      const [first, second, third] = members.map(m => m.id) as [string, string, string];
      await sql`update network.members set prefs=jsonb_set(coalesce(prefs,'{}'::jsonb),'{categoriesOptIn}','["hobby"]'::jsonb)
        where app_id=${app.id} and id=${first}`;
      const now = clock.now();
      const fixture = new Mini(members, { app: app.id, inlineJudge: holdEveryItem.inline, plans: false, growth: false });
      fixture.clock.set(now);
      fixture.verify(first, second, third);
      await fixture.onboard(first, second, third);
      const alternates = scenario === "roster changed" ? [third] : [];
      fixture.propose([first, second], { category: "hobby", objective: "find a climbing partner", alternates });
      expect(await fixture.runUntil(() => fixture.net.reviewQueue().length > 0, 2 * DAY)).toBe(true);
      const oppId = fixture.net.reviewQueue()[0]!.oppId;
      expect(fixture.net.decide(oppId, "approve", { reviewer: "fixture-staff", revision: 0 })).toEqual({ ok: true });
      const saved = fixture.net.exportState();
      const opp = saved.opps.find(o => o.id === oppId)!;
      expect(opp.review).toMatchObject({ decision: "approve", approver: "staff", reviewer: "fixture-staff" });
      const rosters = [[first, second], ...alternates.flatMap(id => [[id, second], [first, id]])];
      expect([...opp.review!.judgedRosters!].sort()).toEqual(rosters.map(r => r.sort().join("|")).sort());
      const deliveryId = `${first}:probe-roster-queue`;
      opp.stage = "probing";
      opp.status = [[first, "probing"], [second, "queued"]];
      opp.first = first;
      opp.contacted = [first];
      opp.sentAt = { [first]: now };
      opp.probeDelivery = { [first]: deliveryId };
      saved.members.find(m => m.id === first)!.awaiting = { kind: "probe", oppId, probeReceiptId: deliveryId, at: now };
      await adapter.queue.setLineSafety("review");
      await rt.unitOfWork(net => {
        net.importState({ ...net.exportState(), members: saved.members, opps: saved.opps });
        rt.unit.sends.push({ id: deliveryId, memberId: first, to: people[0]!.e164, body: "Up for climbing with someone nearby this week?",
          kind, type: "probe", oppId, proactive: kind === "proactive", system: false, ts: now });
      });
      expect(await adapter.queue.statusOf(deliveryId)).toBe("retry_scheduled");
      clock.advance(HOUR);
      const early = scenario === "early yes" ? "Yes I am in" : scenario === "early no" ? "No thanks" : undefined;
      const heldAt = clock.now();
      const pending = async () => {
        const state = (await rt.pg.load())!;
        const current = state.opps.find(o => o.id === oppId)!;
        expect(current.status).toContainEqual([first, "probing"]);
        expect(current.stage).toBe("probing");
        expect(current.probeDeclinedAt?.[first]).toBeUndefined();
        expect(current.bookedTold ?? []).toEqual([]);
        expect(state.members.find(m => m.id === first)?.awaiting?.probeReceiptId).toBe(deliveryId);
        expect(state.interactions.find(row => row.id === oppId)).toBeUndefined();
      };
      if (early) {
        await turn("held-reply", early);
        expect(calls.filter(call => call.idempotencyKey === `tn:${deliveryId}`)).toEqual([]);
        await pending();
      }
      if (scenario === "refused") {
        await sql`update network.members set prefs=prefs || ${{ categoriesOptIn: ["events"] }}::jsonb where app_id=${app.id} and id=${first}`;
      }
      if (scenario === "roster changed") {
        await rt.unitOfWork(async net => {
          await net.onInbound({ id: "roster-queue-stop", memberId: second, body: "STOP", keyword: "STOP", ts: clock.now(), channel: "sms" });
        });
        const changed = (await rt.pg.load())!.opps.find(o => o.id === oppId)!;
        expect(changed).toMatchObject({ roster: 1, participants: [first, third] });
      }
      if (scenario !== "pending") await adapter.queue.setLineSafety(undefined);
      clock.advance(HOUR);
      await rt.deliver();
      await rt.deliver();
      const sent = scenario === "roster unchanged" || scenario === "declined" || !!early;
      expect(await adapter.queue.statusOf(deliveryId)).toBe(sent ? "sent" : scenario === "pending" ? "retry_scheduled" : "suppressed_ineligible");
      expect(calls.filter(call => call.idempotencyKey === `tn:${deliveryId}`)).toHaveLength(sent ? 1 : 0);
      if (early) {
        await turn("received-before-acceptance", early, heldAt);
        await pending();
        await turn("received-in-future", early, clock.now() + 1);
        await pending();
        await turn("received-after-acceptance", early);
        const state = (await rt.pg.load())!;
        if (scenario === "early yes") expect(state.opps.find(o => o.id === oppId)?.status).toContainEqual([first, "available"]);
        else expect(state.interactions.find(row => row.id === oppId)).toMatchObject({
          outcome: "declined", declinedBy: [first], declinedAt: { [first]: clock.now() },
        });
      } else if (scenario === "declined") {
        expect(await turn("signed-probe-no", "No thanks")).toMatchObject({ outcome: "handled" });
        const state = (await rt.pg.load())!;
        expect(state.interactions.find(row => row.id === oppId)).toMatchObject({
          outcome: "declined", declinedBy: [first], declinedAt: { [first]: clock.now() },
        });
      } else if (scenario !== "roster changed") {
        clock.set(now + 2 * DAY);
        await rt.tick();
        const state = (await rt.pg.load())!;
        expect(state.opps.find(row => row.id === oppId)?.stage).toBe("closed");
        expect(state.interactions.find(row => row.id === oppId)).toMatchObject({
          outcome: "expired", declinedBy: [], noResponse: sent ? [first] : [],
        });
        expect(state.counters.probeExpired).toBe(sent ? 1 : 0);
      } else {
        const [reask] = await sql<{ id: string }[]>`select id from network.messages where app_id=${app.id} and opportunity_id=${oppId}
          and member_id=${first} and type='probe' and direction='outbound' and id<>${deliveryId}`;
        expect(reask).toBeDefined();
        expect(await adapter.queue.statusOf(reask!.id)).toBe("sent");
        if (kind === "proactive") {
          clock.advance(2 * DAY);
          await rt.tick();
          const late = await turn("late-yes-after-expiry", "Yes I'm in!");
          expect(late).toMatchObject({ outcome: "handled", replies: [copyFor(brandOf(app)).probeEnded] });
          expect(await turn("second-late-yes", "yes")).toMatchObject({ outcome: "handled", replies: [] });
          const after = (await rt.pg.load())!.opps.find(o => o.id === oppId)!;
          expect(after.status).not.toContainEqual([first, "available"]);
        }
      }
    } finally {
      await service.close();
      await sql.close();
      await dropDb(url);
    }
  },
);

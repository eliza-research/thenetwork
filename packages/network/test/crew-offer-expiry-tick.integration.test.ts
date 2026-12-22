// spec/crewOffer.md, "An offer resolves after every reply or once more than three days pass"
import { expect, test } from "vitest";
import { DAY, HOUR, MINUTE, SimClock } from "@thenetwork/core";
import type { SendRequest } from "../../blooio/src/types.ts";
import { APPS } from "../../platform/src/apps.ts";
import { dropDb, migratedDb, pgAvailable } from "../../db/test/pg.ts";
import { BlooioAdapter } from "../service/channel.ts";
import { NetworkService } from "../service/service.ts";
import { copy } from "../src/copy.ts";
import * as plans from "../../engine/src/plans.ts";
import { Mini, type Spec } from "./mini.ts";

// Monday 2026-11-16 13:00 New York: the crew offer opens after the plan's feedback.
const OPENED = Date.UTC(2026, 10, 16, 18);

test.skipIf(!pgAvailable)("the tick resolves a crew offer once more than three days pass, after that day's plan pass", async () => {
  const url = await migratedDb("crew_offer_expiry_tick");
  const clock = new SimClock(OPENED);
  const app = APPS.friendship;
  const appRuntime = "friendship:nyc";
  const people = [
    { name: "Ari", e164: "+12125550991" },
    { name: "Bren", e164: "+12125550992" },
    { name: "Cory", e164: "+12125550993" },
    { name: "Dee", e164: "+12125550994" },
  ];
  const calls: SendRequest[] = [];
  const adapter = new BlooioAdapter({ app: app.id, from: "+12125550990", clock, log: () => {}, provider: {
    kind: "sim", send: async request => {
      calls.push(request);
      return { providerMessageId: `sim:${request.idempotencyKey}`, status: "sent" };
    },
  } });
  const service = new NetworkService({ url, clock, log: () => {}, photoStorage: null, adapter, networks: [{ id: appRuntime }],
    env: { PLATFORM_ENV: "dev" }, network: { plans: true, growth: false } });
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
      members.push({ id: joined.membership.memberId, name, age: 30, area: "Greenpoint", interests: ["climbing"] });
      await adapter.engaged(e164);
    }
    const ids = members.map(m => m.id) as [string, string, string, string];
    const fixture = new Mini(members, { app: app.id, plans: false, growth: false });
    fixture.clock.set(OPENED);
    fixture.verify(...ids);
    await fixture.onboard(...ids);
    const saved = fixture.net.exportState();
    const crewId = "crew_expiry01";
    // Three members said yes; Dee never answers, so only the three-day expiry can resolve the offer.
    const offer = {
      crew: { id: crewId, activityId: "day_hike", city: "nyc" as const, members: [...ids], cadenceDays: 7,
        hostRotation: [...ids], sessions: [], handedOff: false, slot: { start: OPENED + 7 * DAY } },
      planId: "plan_expiry", at: OPENED, offered: [...ids], yes: ids.slice(0, 3), no: [] as string[],
    };
    await rt.unitOfWork(net => {
      net.importState({ ...net.exportState(), members: saved.members, plans: { ...saved.plans!, crewOffers: [offer] } });
      net.setMatchingEnabled(true, "fixture-admin");
    });
    expect((await rt.pg.load())?.matchingEnabled).toBe(true);
    const offerState = async () => {
      const state = (await rt.pg.load())!;
      return { resolved: state.plans!.crewOffers.find(o => o.crew.id === crewId)?.resolved === true,
        formed: state.plans!.crews.some(c => c.id === crewId) };
    };
    const formedNotices = async () => (await rt.db<{ member_id: string }[]>`select member_id from network.messages
      where app_id=${app.id} and direction='outbound' and starts_with(body, ${copy.crewFormed(plans.activityById.get("day_hike")!.label)})`).map(r => r.member_id).sort();

    // Thursday 09:30 New York: the daily plan pass runs. The offer is 2 days 20.5 hours old, so it stays open.
    clock.set(OPENED + 3 * DAY - 3 * HOUR - 30 * MINUTE);
    await rt.tick();
    expect(await offerState()).toEqual({ resolved: false, formed: false });

    // Thursday 13:01 New York: more than three days have passed. The next plan pass is Friday morning.
    clock.set(OPENED + 3 * DAY + MINUTE);
    await rt.tick();
    expect.soft(await offerState()).toEqual({ resolved: true, formed: true });
    // The crew notice is an info text: it waits for each member's daily send slot (12:00 to 14:00), still on Thursday.
    for (let hour = 1; hour <= 6; hour++) {
      clock.set(OPENED + 3 * DAY + hour * HOUR);
      await rt.tick();
    }
    await rt.deliver();
    expect.soft(await formedNotices()).toEqual(ids.slice(0, 3).sort());
  } finally {
    await service.close();
    await dropDb(url);
  }
}, 120_000);

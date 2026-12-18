import { expect, test } from "vitest";
import { MINUTE, publicAppId, SimClock } from "@thenetwork/core";
import { TURN_PATH, type TurnRequest } from "../../core/src/svc/contract.ts";
import { svcSign } from "../../core/src/svc/svc-auth.ts";
import { serveHttp } from "../../core/src/runtime/http.ts";
import { SQL } from "../../core/src/runtime/postgres.ts";
import { APPS } from "../../platform/src/apps.ts";
import { dropDb, migratedDb, pgAvailable } from "../../db/test/pg.ts";
import { BlooioAdapter } from "../service/channel.ts";
import { NetworkService } from "../service/service.ts";
import { Mini, type Spec } from "./mini.ts";

const START_MS = Date.UTC(2026, 10, 17, 20);

test.skipIf(!pgAvailable).each([
  { text: "On my way", relays: ["Ari is on the way."] },
  { text: "Subway delayed, running late", relays: ["Ari is running a few min late."] },
  { text: "Train got delayed, I'm running 10 min late", relays: ["Ari is running about 10 min late."] },
  { text: "train was delayed yesterday", relays: [] },
  { text: "Her bus is delayed", relays: [] },
])("a signed day-of text \"$text\" sends the other booked person only a direct arrival update", async ({ text, relays: expected }) => {
  const url = await migratedDb("arrival_delay_then_late");
  const sql = new SQL(url);
  const clock = new SimClock(START_MS - 80 * MINUTE);
  const turnSecret = "synthetic-arrival-delay-signing-key";
  const app = APPS.friendship;
  const appRuntime = "friendship:nyc";
  const people = [
    { name: "Ari", e164: "+12125550981" },
    { name: "Bren", e164: "+12125550982" },
  ];
  const adapter = new BlooioAdapter({ app: app.id, from: "+12125550980", clock, log: () => {}, provider: {
    kind: "sim", send: async request => ({ providerMessageId: `sim:${request.idempotencyKey}`, status: "sent" }),
  } });
  const service = new NetworkService({ url, clock, log: () => {}, photoStorage: null, adapter, networks: [{ id: appRuntime }],
    env: { PLATFORM_ENV: "dev", SERVICE_TURN_SECRET: turnSecret }, network: { plans: false, growth: false } });
  const server = await serveHttp({ hostname: "127.0.0.1", port: 0, fetch: request => service.fetch(request) });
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
      members.push({ id: joined.membership.memberId, name, age: 30, area: "Greenpoint", interests: ["climbing"], wants: [{ objective: "find climbing partners", category: "hobby" as const }] });
      await adapter.engaged(e164);
    }
    const ids = members.map(m => m.id) as [string, string];
    const fixture = new Mini(members, { app: app.id, plans: false, growth: false, arrivalBriefs: true });
    fixture.clock.set(clock.now());
    fixture.verify(...ids);
    await fixture.onboard(...ids);
    const oppId = fixture.propose(ids);
    await fixture.answerProbes(ids);
    const saved = fixture.net.exportState();
    const opp = saved.opps.find(o => o.id === oppId)!;
    expect(opp.stage).toBe("scheduled");
    opp.meetingAt = START_MS;
    const meetup = saved.meetups!.meetups.find(m => m.meetupId === oppId)!;
    meetup.startMs = START_MS;
    meetup.closed = false;
    meetup.met = false;
    await rt.unitOfWork(net => {
      net.importState({ ...net.exportState(), members: saved.members, opps: saved.opps, meetups: saved.meetups });
    });

    clock.set(START_MS - 15 * MINUTE);
    const input: TurnRequest = {
      messageId: "fixture-arrival-delay-then-late", channel: "blooio", transport: "imessage",
      app: publicAppId(app.id), receivedAt: clock.now(), from: people[0]!.e164, to: null, text,
    };
    const body = JSON.stringify(input);
    const headers = await svcSign(turnSecret, { method: "POST", path: TURN_PATH, id: input.messageId, body, nowS: Math.floor(clock.now() / 1000) });
    const response = await fetch(`http://127.0.0.1:${server.port}${TURN_PATH}`, {
      method: "POST", headers: { "content-type": "application/json", ...headers }, body,
    });
    expect(response.status).toBe(200);
    await response.json();

    const relays = await sql<{ body: string }[]>`select body from network.messages
      where app_id=${app.id} and opportunity_id=${oppId} and member_id=${ids[1]} and type='relay'`;
    expect(relays.map(row => row.body)).toEqual(expected);
  } finally {
    await server.stop(true);
    await service.close();
    await sql.close();
    await dropDb(url);
  }
});

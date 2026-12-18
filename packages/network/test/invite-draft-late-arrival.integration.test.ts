import { expect, test } from "vitest";
import { publicAppId, MINUTE, SimClock } from "@thenetwork/core";
import { serveHttp, type HttpServer } from "../../core/src/runtime/http.ts";
import { SQL } from "../../core/src/runtime/postgres.ts";
import { TURN_PATH, type TurnRequest, type TurnResponse } from "../../core/src/svc/contract.ts";
import { svcSign } from "../../core/src/svc/svc-auth.ts";
import { lateArrivalNotice } from "../../core/src/generated/groupLateArrival.ts";
import type { SendRequest } from "../../blooio/src/types.ts";
import { APPS } from "../../platform/src/apps.ts";
import { dropDb, migratedDb, pgAvailable } from "../../platform/test/pg.ts";
import { BlooioAdapter } from "../service/channel.ts";
import { NetworkService } from "../service/service.ts";
import { Mini, START } from "./mini.ts";

const climber = (id: string, name: string) => ({ id, name, age: 30, area: "Greenpoint", interests: ["climbing", "hiking"], skills: ["belaying"],
  wants: [{ objective: "find a regular climbing partner", category: "hobby" as const }] });

const late = { name: "late report", text: "I'm running late.", reply: "I’ll pass along a short update where I can.",
  notice: (text: string) => text === lateArrivalNotice };
const move = { name: "reschedule request", text: "Can we move it to 7pm?", reply: expect.stringContaining("I've asked the others about moving"),
  notice: (text: string) => text.startsWith("Could your meeting move from") };
const asks = [undefined, "My friend Sam would love this, can you invite them?", "Can I bring my friend Sam?"];

test.skipIf(!pgAvailable).each([late, move].flatMap(report => asks.map(ask => ({ ask, report }))))("a signed $report.name reaches the booked group after the invite request $ask", async ({ ask, report }) => {
  const url = await migratedDb("invite_draft_late");
  const sql = new SQL(url);
  const app = APPS.friendship;
  const key = "synthetic-invite-draft-late-signing-key";
  const staffToken = "synthetic-invite-draft-late-staff-token";
  const clock = new SimClock(START);
  const calls: SendRequest[] = [];
  const adapter = new BlooioAdapter({ app: app.id, from: "+12125550380", clock, log: () => {}, provider: {
    kind: "sim",
    send: async request => {
      calls.push(request);
      return { providerMessageId: `sim:${request.idempotencyKey}`, status: "sent" };
    },
  } });
  const service = new NetworkService({ url, clock, log: () => {}, adapter: () => adapter, photoStorage: null,
    env: { PLATFORM_ENV: "dev", SERVICE_TURN_SECRET: key }, networks: [{ id: "friendship:nyc", matchingEnabled: false }],
    tokens: `safety@friendship:${staffToken}` });
  let signedServer: HttpServer | undefined;
  try {
    await service.start();
    signedServer = await serveHttp({ hostname: "127.0.0.1", port: 0, fetch: request => service.fetch(request) });
    const phones = ["+12125550381", "+12125550382", "+12125550383"];
    const names = ["Ana Diaz", "Ben Ito", "Cy Moss"];
    const members = [];
    for (const [index, e164] of phones.entries()) {
      const name = names[index]!;
      const joined = await service.accounts.join(app, { e164, personId: null }, { firstName: name, age: 30, consent: { sms: true, wording: app.consent.text } });
      if (!joined.ok) throw new Error(`Fixture join refused for ${name}`);
      members.push(climber(joined.membership.memberId, name));
      for (const check of ["age", "liveness"]) {
        const response = await service.fetch(new Request(`http://127.0.0.1/apps/friendship/members/${encodeURIComponent(joined.membership.memberId)}/verify`, {
          method: "POST", headers: { authorization: `Bearer ${staffToken}`, "content-type": "application/json" },
          body: JSON.stringify({ check, result: "pass", note: "Invite draft late arrival fixture" }),
        }));
        expect(await response.json()).toEqual({ ok: true });
      }
    }
    const ids = members.map(member => member.id);
    const world = new Mini(members, { app: app.id, plans: false, growth: false });
    world.verify(...ids);
    await world.onboard(...ids);
    const oppId = world.propose(ids);
    await world.answerProbes(ids);
    const state = world.net.exportState();
    const opp = state.opps.find(p => p.id === oppId)!;
    const meetingAt = opp.meetingAt!;
    expect(opp).toMatchObject({ stage: "scheduled", bookedTold: expect.arrayContaining(ids) });
    const rt = service.runtimes.get("friendship:nyc")!;
    clock.set(meetingAt - 20 * MINUTE);
    for (const phone of phones) await adapter.engaged(phone);
    await sql`update network.members set prefs=prefs || ${{ quietHours: [0, 0] }}::jsonb where app_id=${app.id}`;
    const bookings = await rt.unitOfWork(net => {
      net.importState({ ...net.exportState(), members: state.members, opps: state.opps });
      return ids.map((memberId, index) => {
        const id = `fixture-group-booking:${oppId}:${memberId}`;
        rt.unit.sends.push({ id, memberId, to: phones[index], kind: "transactional", type: "proposal", oppId,
          body: "Your climbing session is booked at the park.", bookingRoster: ids, proactive: false, system: false, ts: clock.now() });
        return id;
      });
    });
    for (const id of bookings) expect(await adapter.queue.statusOf(id)).toBe("sent");
    const turn = async (messageId: string, text: string) => {
      const body = JSON.stringify({ messageId, channel: "blooio", from: phones[0]!, to: null, text,
        transport: "imessage", receivedAt: clock.now(), app: publicAppId(app.id) } satisfies TurnRequest);
      const headers = await svcSign(key, { method: "POST", path: TURN_PATH, body, id: messageId, nowS: Math.floor(clock.now() / 1000) });
      const response = await fetch(new URL(TURN_PATH, signedServer!.url), { method: "POST", headers, body });
      expect(response.status).toBe(200);
      return await response.json() as TurnResponse;
    };
    if (ask) {
      const asked = await turn("synthetic-invite-request", ask);
      expect(asked).toMatchObject({ outcome: "handled", replies: [expect.stringContaining("Sam")] });
      clock.advance(5 * MINUTE);
    }
    const sent = await turn("synthetic-booking-report", report.text);
    expect(sent).toMatchObject({ outcome: "handled", replies: [report.reply] });
    await rt.deliver();
    const stored = await sql`select body from network.messages where app_id=${app.id} and direction='inbound' and body=${report.text}`;
    expect(stored).toHaveLength(1);
    expect(calls.filter(call => report.notice(call.text)).map(call => call.to).sort()).toEqual(phones.slice(1));
    if (ask) {
      const vouch = await turn("synthetic-vouch", "3 years, well");
      expect(vouch).toMatchObject({ outcome: "handled", replies: [expect.stringContaining("Sam")] });
    }
  } finally {
    await signedServer?.stop(true);
    await service.close();
    await sql.close();
    await dropDb(url);
  }
});

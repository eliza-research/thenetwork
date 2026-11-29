import { expect, test } from "vitest";
import { SimClock } from "@thenetwork/core";
import type { SendRequest } from "../../blooio/src/types.ts";
import { SQL } from "../../core/src/runtime/postgres.ts";
import { TURN_PATH, type TurnRequest } from "../../core/src/svc/contract.ts";
import { svcSign } from "../../core/src/svc/svc-auth.ts";
import { APPS } from "../../platform/src/apps.ts";
import { dropDb, migratedDb, pgAvailable } from "../../platform/test/pg.ts";
import { BlooioAdapter } from "../service/channel.ts";
import { NetworkService } from "../service/service.ts";
import { Mini } from "./mini.ts";

// docs/network.md, founder decision 4d: "WEEKLY OFF" stops the weekly check-in.
test.skipIf(!pgAvailable)("a queued weekly check-in does not arrive after the member turns weekly check-ins off", async () => {
  const url = await migratedDb("weekly_checkin_claim");
  const sql = new SQL(url);
  const clock = new SimClock(Date.UTC(2026, 10, 8, 21)); // Sunday 16:00 New York, inside the send window.
  const app = APPS.friends;
  const secret = "synthetic-weekly-checkin-signing-key";
  const calls: SendRequest[] = [];
  const adapter = new BlooioAdapter({ app: app.id, from: "+12125550580", clock, log: () => {},
    provider: { kind: "sim", async send(request) {
      calls.push(request);
      return { providerMessageId: `sim:${request.idempotencyKey}`, status: "sent", acceptedAt: clock.now() };
    } },
  });
  const service = new NetworkService({ url, clock, photoStorage: null, notify: false, log: () => {}, adapter: () => adapter,
    env: { PLATFORM_ENV: "dev", SERVICE_TURN_SECRET: secret },
    networks: [{ id: "friends:nyc", matchingEnabled: false }], network: { plans: false, growth: false, runHour: 16 },
  });
  try {
    await service.start();
    const members = [];
    for (const [name, e164] of [["Ari", "+12125550581"], ["Bea", "+12125550582"]] as const) {
      const joined = await service.accounts.join(app, { e164, personId: null }, { firstName: name, age: 30, consent: { sms: true, wording: app.consent.text } });
      if (!joined.ok) throw new Error(`Fixture join refused for ${name}: ${joined.error}`);
      members.push({ id: joined.membership.memberId, personId: joined.membership.personId, name, e164, age: 30 });
    }
    const [off, on] = [members[0]!, members[1]!];
    const mini = new Mini(members, { app: app.id });
    await mini.onboard(off.id, on.id);
    const rt = service.runtimeFor(app.id)!;
    const saved = mini.net.exportState().members.map(member => ({ ...member, weekly: true, lastCheckinAt: undefined }));
    await rt.unitOfWork(net => net.importState({ ...net.exportState(), members: saved }));
    await adapter.lineSafety("review", "fixture");
    await service.tick();
    const queued = await sql<{ id: string; member_id: string }[]>`select id, member_id from network.messages
      where app_id=${app.id} and direction='outbound' and body like 'What''s your week like%' order by member_id`;
    expect(queued).toHaveLength(2);
    const attempted = () => calls.filter(call => call.text.startsWith("What's your week like")).map(call => call.to);
    expect(attempted()).toEqual([]);
    for (const row of queued) expect(await adapter.queue.statusOf(row.id)).toBe("retry_scheduled");

    clock.advance(60 * 60 * 1000);
    const turn: TurnRequest = { app: app.id, messageId: "weekly-off", channel: "blooio", from: off.e164, to: null,
      transport: "imessage", text: "WEEKLY OFF", receivedAt: clock.now() };
    const body = JSON.stringify(turn);
    const headers = await svcSign(secret, { method: "POST", path: TURN_PATH, id: turn.messageId, body, nowS: Math.floor(clock.now() / 1000) });
    expect((await service.fetch(new Request(`http://localhost${TURN_PATH}`, { method: "POST", headers, body }))).status).toBe(200);
    const reload = (id: string) => rt.readState(net => net.exportState().members.find(member => member.id === id)!);
    expect((await reload(off.id)).weekly).toBe(false);
    expect((await reload(on.id)).weekly).toBe(true);

    await adapter.queue.setLineSafety(undefined);
    clock.advance(60 * 60 * 1000);
    await rt.deliver();
    await rt.deliver();
    for (const row of queued) {
      const [stored] = await sql`select status,note,last_error from platform.outbound where id=${row.id}`;
      expect(stored?.status, JSON.stringify(stored)).toBe(row.member_id === off.id ? "suppressed_ineligible" : "sent");
    }
    expect(attempted()).toEqual([on.e164]);
  } finally {
    await service.close();
    await sql.close();
    await dropDb(url);
  }
}, 120_000);

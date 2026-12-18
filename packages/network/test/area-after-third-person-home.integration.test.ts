import { expect, test } from "vitest";
import { publicAppId, SimClock } from "@thenetwork/core";
import { TURN_PATH, type TurnRequest } from "../../core/src/svc/contract.ts";
import { svcSign } from "../../core/src/svc/svc-auth.ts";
import { serveHttp } from "../../core/src/runtime/http.ts";
import { SQL } from "../../core/src/runtime/postgres.ts";
import { APPS } from "../../platform/src/apps.ts";
import { dropDb, migratedDb, pgAvailable } from "../../db/test/pg.ts";
import { BlooioAdapter } from "../service/channel.ts";
import { NetworkService } from "../service/service.ts";

const START_MS = Date.UTC(2026, 10, 17, 16);
const AREA_AGAIN = "Thanks, that helps. When are you usually free, and which neighborhood are you around most?";
const FREE = "Thanks, that helps. When are you usually free?";

test.skipIf(!pgAvailable).each([
  { text: "I love climbing. My parents live in Queens but I live in the East Village.", area: "East Village", next: FREE },
  { text: "I love climbing. My boyfriend lives in Jersey but I'm in Williamsburg.", area: "Williamsburg", next: FREE },
  { text: "I love climbing. My brother lives in Park Slope but I live in Astoria.", area: "Astoria", next: FREE },
  { text: "I love climbing. My sister lives in Astoria and I live in Astoria too.", area: "Astoria", next: FREE },
  { text: "I love climbing. My sister lives in Astoria and works in Harlem.", area: undefined, next: AREA_AGAIN },
  { text: "I love climbing. I told my sister who lives in Williamsburg.", area: undefined, next: AREA_AGAIN },
  { text: "I love climbing. Chelsea and I live in Chelsea.", area: "Chelsea", next: FREE },
  { text: "I love climbing. Chelsea says hi, and I live in Chelsea.", area: "Chelsea", next: FREE },
])("a signed answer \"$text\" keeps the member's own neighborhood, never a third person's", async ({ text, area, next }) => {
  const url = await migratedDb("area_after_third_person_home");
  const sql = new SQL(url);
  const clock = new SimClock(START_MS);
  const turnSecret = "synthetic-area-third-person-signing-key";
  const app = APPS.friendship;
  const appRuntime = "friendship:nyc";
  const e164 = "+12125550971";
  const adapter = new BlooioAdapter({ app: app.id, from: "+12125550970", clock, log: () => {}, provider: {
    kind: "sim", send: async request => ({ providerMessageId: `sim:${request.idempotencyKey}`, status: "sent" }),
  } });
  const service = new NetworkService({ url, clock, log: () => {}, photoStorage: null, adapter, networks: [{ id: appRuntime }],
    env: { PLATFORM_ENV: "dev", SERVICE_TURN_SECRET: turnSecret }, network: { plans: false, growth: false } });
  const server = await serveHttp({ hostname: "127.0.0.1", port: 0, fetch: request => service.fetch(request) });
  try {
    await service.start();
    const rt = service.runtimes.get(appRuntime)!;
    const joined = await service.accounts.join(app, { e164, personId: null }, { firstName: "Ari", age: 30, consent: { sms: true, wording: app.consent.text } });
    if (!joined.ok) throw new Error("Fixture join was refused");
    await adapter.engaged(e164);
    let seq = 0;
    const say = async (body: string) => {
      clock.advance(60_000);
      const input: TurnRequest = {
        messageId: `fixture-area-third-person-${++seq}`, channel: "blooio", transport: "imessage",
        app: publicAppId(app.id), receivedAt: clock.now(), from: e164, to: null, text: body,
      };
      const json = JSON.stringify(input);
      const headers = await svcSign(turnSecret, { method: "POST", path: TURN_PATH, id: input.messageId, body: json, nowS: Math.floor(clock.now() / 1000) });
      const response = await fetch(`http://127.0.0.1:${server.port}${TURN_PATH}`, {
        method: "POST", headers: { "content-type": "application/json", ...headers }, body: json,
      });
      expect(response.status).toBe(200);
      await response.json();
    };
    await say(text);

    const replies = await sql<{ body: string }[]>`select body from network.messages
      where app_id=${app.id} and member_id=${joined.membership.memberId} and direction='outbound' order by ts, id`;
    const state = await rt.unitOfWork(net => net.exportState());
    const member = state.members.find(m => m.id === joined.membership.memberId)!;
    expect({ area: member.area, next: replies.at(-1)?.body }).toEqual({ area, next });
  } finally {
    await server.stop(true);
    await service.close();
    await sql.close();
    await dropDb(url);
  }
});

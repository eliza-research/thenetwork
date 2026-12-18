import { expect, test } from "vitest";
import { publicAppId, SimClock } from "@thenetwork/core";
import { TURN_PATH, type TurnRequest } from "../../core/src/svc/contract.ts";
import { svcSign } from "../../core/src/svc/svc-auth.ts";
import { serveHttp } from "../../core/src/runtime/http.ts";
import { SQL } from "../../core/src/runtime/postgres.ts";
import { APPS } from "../../platform/src/apps.ts";
import { dropDb, migratedDb, pgAvailable } from "../../platform/test/pg.ts";
import { BlooioAdapter } from "../service/channel.ts";
import { NetworkService } from "../service/service.ts";

const START_MS = Date.UTC(2026, 10, 17, 16);
const AREA_AGAIN = "Thanks, that helps. When are you usually free, and which neighborhood are you around most?";
const FREE = "Thanks, that helps. When are you usually free?";

test.skipIf(!pgAvailable).each<{ city: "sf" | "chicago"; text: string; area: string | undefined; next: string }>([
  { city: "sf", text: "I love climbing. My sister lives in the Mission.", area: undefined, next: AREA_AGAIN },
  { city: "sf", text: "I love climbing. I used to live in the Mission.", area: undefined, next: AREA_AGAIN },
  { city: "sf", text: "I love climbing. I work in the Mission.", area: undefined, next: AREA_AGAIN },
  { city: "chicago", text: "I love climbing. My brother lives in Wicker Park.", area: undefined, next: AREA_AGAIN },
  { city: "sf", text: "I love climbing. I live in the Mission.", area: "Mission District", next: FREE },
  { city: "sf", text: "I love climbing. I'm in the Mission near my sister.", area: "Mission District", next: FREE },
  { city: "sf", text: "I love climbing. My sister lives in the Mission and I live in the Mission too.", area: "Mission District", next: FREE },
])("a signed answer \"$text\" in $city stores only the member's own neighborhood", async ({ city, text, area, next }) => {
  const url = await migratedDb("area_alias_third_person_city");
  const sql = new SQL(url);
  const clock = new SimClock(START_MS);
  const turnSecret = "synthetic-area-alias-city-signing-key";
  const app = APPS.friendship;
  const appRuntime = `friendship:${city}`;
  const e164 = "+12125550981";
  const service = new NetworkService({ url, clock, log: () => {}, photoStorage: null,
    adapter: (_net, runtime) => new BlooioAdapter({ app: runtime.app.id, city: runtime.city, clock, from: "+12125550980", env: {}, log: () => {},
      provider: { kind: "sim", send: async request => ({ providerMessageId: `sim:${request.idempotencyKey}`, status: "sent" }) } }),
    networks: [{ id: appRuntime }],
    env: { PLATFORM_ENV: "dev", SERVICE_TURN_SECRET: turnSecret }, network: { plans: false, growth: false } });
  const server = await serveHttp({ hostname: "127.0.0.1", port: 0, fetch: request => service.fetch(request) });
  try {
    await service.start();
    const rt = service.runtimes.get(appRuntime)!;
    const joined = await service.accounts.join(app, { e164, personId: null }, { firstName: "Ari", age: 30, homeCity: city, consent: { sms: true, wording: app.consent.text } });
    if (!joined.ok) throw new Error("Fixture join was refused");
    const input: TurnRequest = {
      messageId: "fixture-area-alias-city-1", channel: "blooio", transport: "imessage",
      app: publicAppId(app.id), receivedAt: clock.now(), from: e164, to: null, text,
    };
    clock.advance(60_000);
    const json = JSON.stringify({ ...input, receivedAt: clock.now() });
    const headers = await svcSign(turnSecret, { method: "POST", path: TURN_PATH, id: input.messageId, body: json, nowS: Math.floor(clock.now() / 1000) });
    const response = await fetch(`http://127.0.0.1:${server.port}${TURN_PATH}`, {
      method: "POST", headers: { "content-type": "application/json", ...headers }, body: json,
    });
    expect(response.status).toBe(200);
    await response.json();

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

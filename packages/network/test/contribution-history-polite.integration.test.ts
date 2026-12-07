import { expect, test } from "vitest";
import { DAY, SimClock } from "@thenetwork/core";
import type { SendRequest } from "../../blooio/src/types.ts";
import { serveHttp, type HttpServer } from "../../core/src/runtime/http.ts";
import { TURN_PATH, TURN_RECEIPT_PATH, type TurnReceiptRequest, type TurnRequest, type TurnResponse } from "../../core/src/svc/contract.ts";
import { svcSign } from "../../core/src/svc/svc-auth.ts";
import { holdEveryItem } from "../../engine/src/reviewJudge.ts";
import { APPS } from "../../platform/src/apps.ts";
import { dropDb, migratedDb, pgAvailable } from "../../platform/test/pg.ts";
import { BlooioAdapter } from "../service/channel.ts";
import { NetworkService } from "../service/service.ts";

// spec/contributionHistory.md: "An explicit, signed request can read history".
// A polite form of the same request is still that explicit request, and the
// page guidance ("Show my contribution history page 2") must keep working
// when the member adds "please".
test.runIf(pgAvailable)("a polite contribution history request reads the member's history page", async () => {
  const name = "contribution_history_polite";
  const url = await migratedDb(name);
  const clock = new SimClock(Date.UTC(2026, 10, 16, 15));
  const app = APPS.friends;
  const networkId = "friends:nyc";
  const secret = `synthetic-contribution-history-polite-${name}`;
  const ari = { first: "Ari", e164: "+12125550490" };
  const calls: SendRequest[] = [];
  const adapter = new BlooioAdapter({ app: app.id, from: "+12125550489", clock, log: () => {}, provider: {
    kind: "sim", send: async request => {
      calls.push(request);
      return { providerMessageId: `sim:${request.idempotencyKey}`, status: "sent" };
    },
  } });
  const service = new NetworkService({
    url, clock, log: () => {}, photoStorage: null, adapter: () => adapter, notify: false,
    env: { PLATFORM_ENV: "dev", SERVICE_TURN_SECRET: secret }, reviewJudge: holdEveryItem.judge,
    networks: [{ id: networkId }], devMatching: [networkId],
    network: { plans: false, growth: false, maxNewPerDay: 0 },
    tokens: "reviewer@friends:contribution-reviewer,safety@friends:contribution-safety",
  });
  let loopback: HttpServer | undefined;
  const post = async (path: string, id: string, value: TurnRequest | TurnReceiptRequest) => {
    const body = JSON.stringify(value);
    const auth = await svcSign(secret, { method: "POST", path, id, body, nowS: Math.floor(clock.now() / 1000) });
    return fetch(new URL(path, loopback!.url), { method: "POST", headers: { "content-type": "application/json", ...auth }, body });
  };
  const say = async (messageId: string, text: string) => {
    const input: TurnRequest = { app: app.id, from: ari.e164, messageId, text, channel: "blooio", transport: "imessage", to: null, receivedAt: clock.now() };
    const response = await post(TURN_PATH, messageId, input);
    const outcome = await response.json() as TurnResponse;
    expect(response.status, `${messageId}: ${JSON.stringify(outcome)}`).toBe(200);
    if (outcome.outcome === "handled" && outcome.replyIds.length) {
      await post(TURN_RECEIPT_PATH, `${messageId}:receipt`, {
        channel: input.channel, messageId, replyIds: outcome.replyIds,
        outcome: "accepted", providerMessageIds: outcome.replyIds.map(id => `sim:${id}`), historyRecorded: true,
      });
    }
    return outcome;
  };
  try {
    await service.start();
    loopback = await serveHttp({ hostname: "127.0.0.1", port: 0, fetch: incoming => service.fetch(incoming) });
    const joined = await service.accounts.join(app, { e164: ari.e164, personId: null }, {
      firstName: ari.first, age: 30, homeCity: "nyc", neighborhood: "Inwood", interests: ["hiking"],
      consent: { sms: true, wording: app.consent.text },
    });
    if (!joined.ok) throw new Error("Fixture join refused");
    const owner = joined.membership.memberId;
    const t = clock.now() - DAY;
    const events = [
      { id: "polite-history-joined", type: "member_joined", member: owner, age: 30, t },
      ...Array.from({ length: 6 }, (_, i) => ({
        id: `polite-history-review-${i}`, type: "review_completed", member: owner, items: 1, t: t + i + 1,
      })),
    ];
    const rows = events.map(event => ({
      app_id: app.id, id: event.id, type: event.type, member_id: owner, t: new Date(event.t), event,
    }));
    await service.sql`insert into network.capital_events ${service.sql(rows)}`;

    const first = await say("history-polite-first", "please show my contribution history");
    expect(first).toMatchObject({ outcome: "handled", reason: "contribution_history" });
    if (first.outcome !== "handled") throw new Error("expected handled outcome");
    expect(first.replies[0]).toContain("(1 of 2)");
    expect(first.replies[0]).toContain("Helped review for the Network");

    const second = await say("history-polite-second", "Show my contribution history page 2 please");
    expect(second).toMatchObject({ outcome: "handled", reason: "contribution_history" });
    if (second.outcome !== "handled") throw new Error("expected handled outcome");
    expect(second.replies[0]).toContain("(2 of 2)");
  } finally {
    await loopback?.stop(true);
    await service.close();
    await dropDb(url);
  }
});

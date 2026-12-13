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
import { createExchangeItem } from "../service/exchange-store.ts";
import { NetworkService } from "../service/service.ts";
import type { ParsedExchangeDraft } from "../src/exchange.ts";

// spec/localExchange.md: only a direct thread command may publish a listing.
// The "my listings" reply numbers every listing, and the no-match reply sends
// the member to that list for the "numbered draft refs", so "publish <number>"
// must act on the listing that carries that number in the list.
test.runIf(pgAvailable)("publish by the number in my listings publishes that numbered draft", async () => {
  const name = "exchange_publish_number";
  const url = await migratedDb(name);
  const clock = new SimClock(Date.UTC(2026, 10, 16, 15));
  const app = APPS.ntwrk;
  const networkId = "ntwrk:nyc";
  const secret = `synthetic-exchange-publish-number-${name}`;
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
    tokens: "reviewer@ntwrk:exchange-reviewer,safety@ntwrk:exchange-safety",
  });
  let loopback: HttpServer | undefined;
  const request = (path: string, init?: RequestInit) => fetch(new URL(path, loopback!.url), init);
  const post = async (path: string, id: string, value: TurnRequest | TurnReceiptRequest) => {
    const body = JSON.stringify(value);
    const auth = await svcSign(secret, { method: "POST", path, id, body, nowS: Math.floor(clock.now() / 1000) });
    return request(path, { method: "POST", headers: { "content-type": "application/json", ...auth }, body });
  };
  const say = async (messageId: string, text: string) => {
    const input: TurnRequest = { from: ari.e164, messageId, text, channel: "blooio", transport: "imessage", to: null, receivedAt: clock.now() };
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
    const rt = service.runtimes.get(networkId)!;
    await say("join-hello", "hello");
    const joined = await say("join", `${ari.first}, 30`);
    if (joined.outcome !== "handled" || !joined.memberId) throw new Error(`Fixture join refused: ${JSON.stringify(joined)}`);
    const memberId = joined.memberId;
    await adapter.engaged(ari.e164);
    for (const check of ["age", "liveness"]) await request(`/apps/ntwrk/members/${encodeURIComponent(memberId)}/verify`, {
      method: "POST", headers: { authorization: "Bearer exchange-safety", "content-type": "application/json" },
      body: JSON.stringify({ check, result: "pass", note: "Exchange publish number fixture" }),
    });
    const person = (await service.accounts.personFor(ari.e164))!;
    const membership = (await service.people.getMembership(person.id, "ntwrk"))!;
    await service.people.putMembership({ ...membership, profile: { ...membership.profile, lanesPreferences: { exchangeEnabled: true, publicTags: [] } } });
    await rt.identities();

    const draft = (title: string): ParsedExchangeDraft => ({
      side: "offering", category: "items", subCategory: "items_free", mode: "free",
      title, summary: `${title} ready for pickup in Williamsburg.`, city: "nyc",
      neighborhood: "Williamsburg", priceCents: 0, tags: [], sharedRoommateGenderPref: null, ttlMs: 7 * DAY,
    });
    const seed = async (title: string, status: "draft" | "active", ageMs: number) => {
      const created = await service.sql.begin(tx => createExchangeItem(tx, {
        memberId, memberAge: 30, qualityBand: "Q2Standard", draft: draft(title), status, now: clock.now() - ageMs,
      }));
      if (!created.ok) throw new Error(`seed ${title}: ${created.reason}`);
      return created.item;
    };
    // Newest first in the list: 1 active, 2 draft, 3 draft.
    const active = await seed("Active chalk bag", "active", 0);
    const numbered = await seed("Draft chalk bag", "draft", DAY);
    const other = await seed("Draft lamp", "draft", 2 * DAY);

    const list = await say("list", "my listings");
    expect(list).toMatchObject({ outcome: "handled", reason: "exchange" });
    const listBody = list.outcome === "handled" ? list.replies.join("\n") : "";
    expect(listBody).toContain(`1. ${active.ref} (active) — Active chalk bag`);
    expect(listBody).toContain(`2. ${numbered.ref} (draft) — Draft chalk bag`);
    expect(listBody).toContain(`3. ${other.ref} (draft) — Draft lamp`);

    const published = await say("publish-2", "publish 2");
    expect(published).toMatchObject({ outcome: "handled", reason: "exchange" });
    const publishBody = published.outcome === "handled" ? published.replies.join("\n") : "";
    expect(publishBody).toContain(`Published ${numbered.ref}: Draft chalk bag.`);

    const rows = await service.sql<{ ref: string; status: string }[]>`
      select ref, status from network.exchange_items where member_id = ${memberId} order by created_at desc`;
    expect(rows).toEqual([
      { ref: active.ref, status: "active" },
      { ref: numbered.ref, status: "active" },
      { ref: other.ref, status: "draft" },
    ]);
  } finally {
    await loopback?.stop(true);
    await service.close();
    await dropDb(url);
  }
}, 300_000);

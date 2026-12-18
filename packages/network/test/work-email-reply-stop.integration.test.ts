import { expect, test } from "vitest";
import { DAY, SimClock } from "@thenetwork/core";
import type { SendRequest } from "../../blooio/src/types.ts";
import { serveHttp, type HttpServer } from "../../core/src/runtime/http.ts";
import { SQL } from "../../core/src/runtime/postgres.ts";
import { APPS } from "../../platform/src/apps.ts";
import { dropDb, migratedDb, pgAvailable } from "../../platform/test/pg.ts";
import { BlooioAdapter } from "../service/channel.ts";
import { NetworkService, WORK_EMAIL_WEBHOOK_PATH } from "../service/service.ts";

// A reply on a warm email intro arrives as the work-comms twin sends it: {type: "email.replied", from, text}.
const START = Date.UTC(2026, 10, 18, 19);

async function replyToWarmEmail(name: string, replyText: string) {
  const url = await migratedDb(`work_email_reply_${name}`);
  const sql = new SQL(url);
  const clock = new SimClock(START);
  const app = APPS.career;
  const networkId = `${app.id}:nyc`;
  const people = [
    { name: "Sam", e164: "+12125550971", email: "sam@example.com" },
    { name: "Alex", e164: "+12125550972", email: "alex@example.com" },
  ];
  const calls: SendRequest[] = [];
  const adapter = new BlooioAdapter({ app: app.id, from: "+12125550970", clock, log: () => {}, provider: {
    kind: "sim", send: async request => {
      calls.push(request);
      return { providerMessageId: `sim:${request.idempotencyKey}`, status: "sent" };
    },
  } });
  const stub: HttpServer = await serveHttp({ port: 0, hostname: "127.0.0.1", fetch: async req => {
    if (new URL(req.url).pathname === "/work-email/send") return Response.json({ ok: true, id: "em_1", sentAt: clock.now() });
    return Response.json({ ok: false }, { status: 404 });
  } });
  const service = new NetworkService({
    url, clock, log: () => {}, photoStorage: null, adapter: () => adapter, notify: false,
    env: {
      PLATFORM_ENV: "dev", SERVICE_TURN_SECRET: `synthetic-work-email-reply-${name}`,
      WORK_EMAIL_API_URL: `http://127.0.0.1:${stub.port}/work-email`, WORK_EMAIL_API_KEY: "work-email-secret",
    },
    networks: [{ id: networkId, matchingEnabled: false }],
    network: { plans: false, growth: false, maxNewPerDay: 0 },
  });
  let loopback: HttpServer | undefined;
  try {
    await service.start();
    loopback = await serveHttp({ hostname: "127.0.0.1", port: 0, fetch: incoming => service.fetch(incoming) });
    const rt = service.runtimes.get(networkId)!;
    const ids: string[] = [];
    for (const person of people) {
      const invited = await service.accounts.invite(app, person.e164);
      const joined = await service.accounts.join(app, { e164: person.e164, personId: invited?.personId ?? null }, {
        firstName: person.name, age: 31, homeCity: "nyc", consent: { sms: true, wording: app.consent.text },
      });
      if (!joined.ok) throw new Error(`Fixture join refused for ${person.name}`);
      ids.push(joined.membership.memberId);
      await adapter.engaged(person.e164);
      await rt.scoped(async tx => {
        await tx`insert into network.channel_identities (app_id, member_id, channel, address, is_primary)
          values (${app.id}, ${joined.membership.memberId}, 'email', ${person.email}, true) on conflict do nothing`;
      });
    }
    await rt.identities();
    const [cand, mgr] = ids as [string, string];
    const oppId = `work-email-reply-${name}`;
    await rt.unitOfWork(n => {
      const net = n as unknown as {
        members: Map<string, { stage: string; verified?: boolean }>;
        fromProposal(p: Record<string, unknown>, origin: string, now: number): void;
        reveal(o: ReturnType<typeof n.opps.get>): void;
      };
      for (const id of ids) {
        const m = net.members.get(id)!;
        m.stage = "active";
        m.verified = true;
      }
      net.fromProposal({
        id: oppId, kind: "intro", participants: [cand, mgr], alternates: [],
        objective: "Staff engineer intro", category: "professional", city: "nyc",
        window: { start: clock.now(), end: clock.now() + 7 * DAY }, score: 0.9,
        components: { fit: 0.9, mutualBenefit: 0.9, warmPath: 0, novelty: 0.9, timingFit: 0.9, activationCost: 0,
          interruptionCost: 0, load: 0, repetition: 0, socialRisk: 0, confidence: 0.9 },
        exploration: false, explanations: { [cand]: "good fit", [mgr]: "good fit" }, generator: "test", createdAt: clock.now(),
      }, "player", clock.now());
      const opp = n.opps.get(oppId)!;
      if (!n.review(opp.id, "approve", { reviewer: "test-rev", revision: 0 })) opp.review = { ...opp.review!, decision: "approve", reviewer: "fixture" };
      opp.stage = "probing";
      for (const id of ids) {
        opp.primed.add(id);
        opp.contacted.add(id);
        opp.status.set(id, "available");
      }
      net.reveal(opp);
    });
    await rt.flushPendingWorkIntros();
    await rt.deliver();
    const before = await rt.readState(n => n.opps.get(oppId)!.workIntro);
    const stageBefore = await rt.readState(n => n.opps.get(oppId)!.stage);
    expect(before?.channel).toBe("WarmEmail");
    expect(before?.emailSentAt).toBeDefined();

    const response = await fetch(new URL(WORK_EMAIL_WEBHOOK_PATH, loopback.url), {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer work-email-secret" },
      body: JSON.stringify({ type: "email.replied", id: "wrep_1", emailId: "em_1", from: people[1]!.email, text: replyText }),
    });
    expect(response.status).toBe(200);
    const answer = await response.json() as { kind?: string };
    await rt.deliver();

    const after = await rt.readState(n => ({
      optedOut: n.memberList().find(m => m.id === mgr)?.optedOut ?? null,
      emailBounced: n.opps.get(oppId)?.workIntro?.emailBounced ?? false,
      stage: n.opps.get(oppId)?.stage,
    }));
    const [membership] = await sql<{ state: string }[]>`select state from platform.memberships where app_id=${app.id} and member_id=${mgr}`;
    return { kind: answer.kind, stageBefore, ...after, membership: membership?.state, texts: calls.map(call => call.idempotencyKey) };
  } finally {
    await loopback?.stop(true);
    await service.close();
    await stub.stop(true);
    await sql.close();
    await dropDb(url);
  }
}

test.runIf(pgAvailable)("a warm email reply that says 'stop by' keeps the member and the intro", async () => {
  const result = await replyToWarmEmail("stop_by", "Great to meet you Sam! I can stop by your office Thursday at 3pm.");
  expect(result).toMatchObject({ kind: "reply", optedOut: false, emailBounced: false, membership: "active", stage: result.stageBefore });
}, 300_000);

test.runIf(pgAvailable)("a warm email reply that asks to unsubscribe still stops the member", async () => {
  const result = await replyToWarmEmail("unsubscribe", "STOP — please unsubscribe me and remove me from your list.");
  expect(result).toMatchObject({ kind: "stop", optedOut: true, membership: "paused" });
}, 300_000);

for (const replyText of [
  "Hi Sam, stop emailing me. Thanks, Alex",
  "Thanks for reaching out. Do not email me again.",
  "Don't email me again, thanks",
  "Hi Sam,\n\nUnsubscribe.\n\nThanks,\nAlex",
]) {
  test.runIf(pgAvailable)(`a warm email reply that asks to stop email in its own words stops the member: ${replyText}`, async () => {
    const result = await replyToWarmEmail(`email_words_${replyText.length}`, replyText);
    expect(result).toMatchObject({ kind: "stop", optedOut: true, membership: "paused" });
  }, 300_000);
}

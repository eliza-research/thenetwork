import { expect, test } from "vitest";
import { publicAppId, HOUR, MINUTE, SimClock } from "@thenetwork/core";
import type { SendRequest } from "../../blooio/src/types.ts";
import { SQL } from "../../core/src/runtime/postgres.ts";
import { TURN_PATH, type TurnRequest } from "../../core/src/svc/contract.ts";
import { svcSign } from "../../core/src/svc/svc-auth.ts";
import { holdEveryItem } from "../../engine/src/reviewJudge.ts";
import { APPS } from "../../platform/src/apps.ts";
import { dropDb, migratedDb, pgAvailable } from "../../db/test/pg.ts";
import { BlooioAdapter } from "../service/channel.ts";
import {
  gatheringFollowupCommand,
  gatheringRepeatSourcesForEvent,
  saveGatheringFollowup,
} from "../service/monthly-gathering-followup.ts";
import { gatheringRsvpReference } from "../service/monthly-gathering-rsvp.ts";
import { NetworkService } from "../service/service.ts";

async function setupMutualPair(dbName: string) {
  const url = await migratedDb(dbName);
  const sql = new SQL(url);
  const clock = new SimClock(Date.UTC(2026, 10, 16, 17));
  const secret = "synthetic-monthly-gathering-followup-hardening-secret";
  const id = "33acec36-2c04-4dac-9843-eaf002677a0b";
  const groupReviewId = "e37bde0f-ea1e-473f-8092-07eba58aedce";
  const startsAt = clock.now() + 4 * HOUR;
  const endsAt = startsAt + HOUR;
  const app = APPS.ntwrk;
  const key = { id, revision: 1 };
  const sent: SendRequest[] = [];
  const service = new NetworkService({
    url,
    clock,
    photoStorage: null,
    notify: false,
    log: () => {},
    env: { PLATFORM_ENV: "dev", SERVICE_TURN_SECRET: secret },
    reviewJudge: holdEveryItem.judge,
    tokens: "admin@ntwrk:gathering-staff",
    network: { growth: false, plans: false },
    networks: [{ id: "ntwrk:nyc", matchingEnabled: true }],
    adapter: (_net, rt) => new BlooioAdapter({
      app: rt.app.id,
      from: "+12125550100",
      clock,
      log: () => {},
      provider: {
        kind: "sim",
        async send(request) {
          sent.push(request);
          return { providerMessageId: `sim:${request.idempotencyKey}`, status: "sent", acceptedAt: clock.now() };
        },
      },
    }),
  });
  await service.start();
  let seq = 0;
  const send = async (from: string, text: string, receivedAt = clock.now()) => {
    const input: TurnRequest = {
      messageId: `fup-h-${++seq}`,
      channel: "blooio",
      from,
      to: null,
      transport: "imessage",
      app: publicAppId("ntwrk"),
      text,
      receivedAt,
    };
    const body = JSON.stringify(input);
    const headers = await svcSign(secret, { method: "POST", path: TURN_PATH, id: input.messageId, body, nowS: Math.floor(clock.now() / 1000) });
    const response = await service.fetch(new Request(`http://localhost${TURN_PATH}`, { method: "POST", headers, body }));
    return { status: response.status, ...await response.json() } as { status: number; replies?: string[]; reason?: string };
  };
  const joined: { e164: string; memberId: string }[] = [];
  for (const [pos, name] of ["Ari", "Bea", "Cal"].entries()) {
    const e164 = `+1212555061${pos}`;
    expect(await service.accounts.invite(app, e164)).toBeTruthy();
    const res = await service.accounts.join(app, { e164, personId: null }, {
      firstName: name,
      age: 32,
      homeCity: "nyc",
      consent: { sms: true, wording: app.consent.text },
    });
    if (!res.ok) throw new Error(`join failed: ${res.error}`);
    joined.push({ e164, memberId: res.membership.memberId });
    for (const msg of ["I enjoy hiking", "Saturday afternoons work", "Small groups are good"]) {
      clock.advance(MINUTE);
      expect((await send(e164, msg)).status).toBe(200);
    }
  }
  const createdAt = new Date(clock.now());
  await sql`insert into network.monthly_gatherings (app_id,id,city,month,venue_kind,venue_ref,venue_name,
    starts_at,ends_at,capacity,status,revision,created_by,created_at,reviewed_by,reviewed_at)
    values ('ntwrk',${id},'nyc','2026-11','curated','mccarren-park','McCarren Park',${new Date(startsAt)},${new Date(endsAt)},
      3,'approved',1,'creator',${createdAt},'reviewer',${createdAt})`;
  const event = `${gatheringRsvpReference(id)} 1`;
  for (const m of joined) {
    expect((await send(m.e164, `RSVP GATHERING ${event} YES WITH GROUPING`)).reason).toBe("gathering_rsvp");
  }
  await sql`insert into network.monthly_gathering_grouping_reviews
    (app_id,gathering_id,revision,review_id,fingerprint,group_count,member_count,reviewed_by,reviewed_at)
    values ('ntwrk',${id},1,${groupReviewId},${"a".repeat(64)},1,3,'reviewer',${createdAt})`;
  for (const m of joined) {
    await sql`insert into network.monthly_gathering_group_members (app_id,gathering_id,revision,review_id,group_no,member_id)
      values ('ntwrk',${id},1,${groupReviewId},1,${m.memberId})`;
  }
  clock.set(endsAt + 10 * MINUTE);
  const [ari, bea, cal] = [joined[0]!, joined[1]!, joined[2]!];
  expect((await send(ari.e164, `GATHERING ATTENDED ${event} YES`)).status).toBe(200);
  expect((await send(bea.e164, `GATHERING ATTENDED ${event} YES`)).status).toBe(200);
  const ariRef = /reference is ([a-p]{32})/.exec((await send(ari.e164, `GATHERING REFERENCE ${event}`)).replies?.[0] ?? "")?.[1];
  const beaRef = /reference is ([a-p]{32})/.exec((await send(bea.e164, `GATHERING REFERENCE ${event}`)).replies?.[0] ?? "")?.[1];
  expect(ariRef).toBeTruthy();
  expect(beaRef).toBeTruthy();
  clock.advance(MINUTE);
  expect((await send(ari.e164, `GATHERING FOLLOW-UP ${event} ${beaRef} YES`)).status).toBe(200);
  expect((await send(bea.e164, `GATHERING FOLLOW-UP ${event} ${ariRef} YES`)).status).toBe(200);
  return { url, sql, clock, service, app, key, ari, bea, cal, event };
}

test.skipIf(!pgAvailable)("gatheringRepeatSourcesForEvent rejects non-member recipient and mismatched expected metadata", async () => {
  const ctx = await setupMutualPair("mg_followup_hardening_recipient");
  try {
    const baseline = await gatheringRepeatSourcesForEvent(ctx.sql, ctx.service.accounts, ctx.app, ctx.key, ctx.clock.now());
    expect(baseline).toHaveLength(1);
    const source = baseline[0]!;

    // Bug 1: unrelated recipient must not receive another pair's mutual repeat source
    const forOutsider = await gatheringRepeatSourcesForEvent(ctx.sql, ctx.service.accounts, ctx.app, ctx.key, ctx.clock.now(), {
      recipient: { memberId: ctx.cal.memberId, e164: ctx.cal.e164 },
    });
    expect(forOutsider).toEqual([]);

    // Bug 2: expected with mismatched gatheringId, revision, or stale consentVersion must return []
    const wrongEvent = await gatheringRepeatSourcesForEvent(ctx.sql, ctx.service.accounts, ctx.app, ctx.key, ctx.clock.now(), {
      expected: { ...source, gatheringId: "11111111-1111-4111-8111-111111111111" },
    });
    expect(wrongEvent).toEqual([]);

    const wrongRevision = await gatheringRepeatSourcesForEvent(ctx.sql, ctx.service.accounts, ctx.app, ctx.key, ctx.clock.now(), {
      expected: { ...source, revision: source.revision + 1 },
    });
    expect(wrongRevision).toEqual([]);

    const staleConsent = await gatheringRepeatSourcesForEvent(ctx.sql, ctx.service.accounts, ctx.app, ctx.key, ctx.clock.now(), {
      expected: { ...source, consentVersion: "0".repeat(64) },
    });
    expect(staleConsent).toEqual([]);

    // Positive control: matching member recipient and exact expected metadata still succeed
    const validRecipientAndExpected = await gatheringRepeatSourcesForEvent(ctx.sql, ctx.service.accounts, ctx.app, ctx.key, ctx.clock.now(), {
      expected: source,
      recipient: { memberId: ctx.ari.memberId, e164: ctx.ari.e164 },
    });
    expect(validRecipientAndExpected).toEqual([source]);
  } finally {
    await ctx.service.close();
    await ctx.sql.end();
    await dropDb(ctx.url);
  }
});

test.skipIf(!pgAvailable)("saveGatheringFollowup fails closed on missing owner e164, blank hashKey, and blank turn id", async () => {
  const ctx = await setupMutualPair("mg_followup_hardening_auth");
  try {
    const now = ctx.clock.now();
    // Bug 3a: undefined owner.e164 must NOT fall through to exactPhone=null (any phone) in admittedMember
    const missingPhone = await saveGatheringFollowup(
      ctx.sql,
      ctx.service.accounts,
      { app: ctx.app, memberId: ctx.ari.memberId, e164: undefined as unknown as string },
      { ...ctx.key, kind: "reference" },
      { id: "turn-missing-phone", at: now },
      now,
      "real-secret-hash-key",
    );
    expect(missingPhone).toBeUndefined();

    // Bug 3b: blank hashKey must NOT mint predictable empty-key HMAC references
    const blankKey = await saveGatheringFollowup(
      ctx.sql,
      ctx.service.accounts,
      { app: ctx.app, memberId: ctx.ari.memberId, e164: ctx.ari.e164 },
      { ...ctx.key, kind: "reference" },
      { id: "turn-blank-key", at: now },
      now,
      "   ",
    );
    expect(blankKey).toBeUndefined();

    // Bug 3c: blank turn.id must NOT persist empty response_id into attendance table
    const blankTurn = await saveGatheringFollowup(
      ctx.sql,
      ctx.service.accounts,
      { app: ctx.app, memberId: ctx.cal.memberId, e164: ctx.cal.e164 },
      { ...ctx.key, kind: "attendance", yes: true },
      { id: "   ", at: now },
      now,
      "real-secret-hash-key",
    );
    expect(blankTurn).toBeUndefined();
  } finally {
    await ctx.service.close();
    await ctx.sql.end();
    await dropDb(ctx.url);
  }
});

test.skipIf(!pgAvailable)("unblockedPair honors reverse-ordered block/avoid pairs in state", async () => {
  const ctx = await setupMutualPair("mg_followup_hardening_blocks");
  try {
    const [saved] = await ctx.sql<{ state: any }[]>`select state from network.network_state where app_id='ntwrk' and id='ntwrk:nyc'`;
    const baseline = await gatheringRepeatSourcesForEvent(ctx.sql, ctx.service.accounts, ctx.app, ctx.key, ctx.clock.now(), { state: saved!.state });
    expect(baseline).toHaveLength(1);
    const [lo, hi] = baseline[0]!.members;
    const reversedState = { ...saved!.state, blocks: [...(saved!.state.blocks ?? []), `${hi}|${lo}`] };
    const blocked = await gatheringRepeatSourcesForEvent(ctx.sql, ctx.service.accounts, ctx.app, ctx.key, ctx.clock.now(), { state: reversedState });
    expect(blocked).toEqual([]);
  } finally {
    await ctx.service.close();
    await ctx.sql.end();
    await dropDb(ctx.url);
  }
});

test("gatheringFollowupCommand rejects multiline and control-character injections", () => {
  const ref = gatheringRsvpReference("33acec36-2c04-4dac-9843-eaf002677a0b");
  expect(gatheringFollowupCommand(`GATHERING\nATTENDED ${ref} 1 YES`)).toBeUndefined();
  expect(gatheringFollowupCommand(`GATHERING REFERENCE ${ref} 1\r\n`)).toBeUndefined();
});
